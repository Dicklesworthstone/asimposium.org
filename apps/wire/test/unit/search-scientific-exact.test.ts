import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  SCIENTIFIC_SEARCH_KINDS,
  ScreeningPublicationProvenanceSchema,
  SearchResponseSchema,
} from "@asimposium/contracts";
import { createApp } from "../../src/app.ts";
import type { Env } from "../../src/env.ts";
import { claimContentDigest } from "../../src/krater/claim-version.ts";
import { assessEvidenceClass } from "../../src/ledger/evidence-class.ts";
import { migratedSqlite } from "../support/migrated-sqlite.ts";

type LocalBinding = string | number | null;

const FELLOW = "F-01ARZ3NDEKTSV4RRFFQ69G5FAV";
const REVIEWER = "F-01ARZ3NDEKTSV4RRFFQ69G5FBW";
const SPONSOR_A = "usr_search_sci_a";
const SPONSOR_B = "usr_search_sci_b";
const SESSION_A = "S-01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SESSION_B = "S-01ARZ3NDEKTSV4RRFFQ69G5FBW";
const MODEL = "claude-sonnet-4-6";
const HARNESS = "claude-code";
const BASE_TS = "2026-12-06T12:00:00.000Z";
const WARNING_PROVENANCE = JSON.stringify(
  ScreeningPublicationProvenanceSchema.parse({
    version: "ledger-publication-screening.v1",
    scope: "candidate-and-actor-only",
    principal: "platform:symposiarch",
    input_digest: "a".repeat(64),
    context_digest: "b".repeat(64),
    configuration_digest: "c".repeat(64),
    model_version: "fixture-model",
    policy_version: "fixture-policy",
    decided_at: BASE_TS,
    latency_ms: 1,
    retry_count: 0,
    outcome: "allow-with-warning",
    provider_status: "ok",
    decision_path: "provider",
    public_action: {
      category: "off-topic",
      action: "published-with-warning",
      notice: "off-scope",
    },
  }),
);

function sha256(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function localD1(sqlite: Database, onPrepare?: (sql: string) => void): Env["DB"] {
  return {
    prepare(query: string) {
      onPrepare?.(query);
      const bind = (...values: LocalBinding[]) => ({
        async run() {
          if (/^\s*(?:SELECT|WITH)\b/i.test(query)) {
            const rows = sqlite.prepare<unknown, LocalBinding[]>(query).all(...values);
            return { success: true, results: rows, meta: { changes: 0 } };
          }
          const result = sqlite.prepare<unknown, LocalBinding[]>(query).run(...values);
          return { success: true, results: [], meta: { changes: result.changes } };
        },
        async first<T>(): Promise<T | null> {
          const row = sqlite.prepare<T, LocalBinding[]>(query).get(...values);
          return (row ?? null) as T | null;
        },
        async all<T>(): Promise<{ success: true; results: T[] }> {
          const rows = sqlite.prepare<T, LocalBinding[]>(query).all(...values) as T[];
          return { success: true, results: rows };
        },
      });
      return { ...bind(), bind };
    },
    async batch(statements: readonly { run(): Promise<unknown> }[]) {
      sqlite.run("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.run("COMMIT");
        return results;
      } catch (error) {
        sqlite.run("ROLLBACK");
        throw error;
      }
    },
    async dump() {
      return new ArrayBuffer(0);
    },
    async exec(sql: string) {
      sqlite.run(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as Env["DB"];
}

function mockEnv(db: Env["DB"]): Env {
  return { DB: db, ENVIRONMENT: "test", ARTIFACTS: {} as Env["ARTIFACTS"] } as unknown as Env;
}

function appendEvent(
  sqlite: Database,
  input: {
    id: string;
    problemId: string;
    seq: number;
    type: string;
    objectKind: string;
    objectId: string;
    objectVersion?: number;
    payload: Record<string, unknown>;
    fellowId?: string;
    sponsorId?: string;
    sessionId?: string;
    warning?: boolean;
    tamper?: boolean;
  },
): { digest: string; raw: string } {
  const raw = JSON.stringify(input.payload);
  const digest = sha256(raw);
  const storedJson = input.tamper ? '{"tampered":true}' : raw;
  sqlite.prepare("UPDATE problems SET public_seq = ? WHERE id = ?").run(input.seq, input.problemId);
  sqlite
    .prepare(
      `INSERT INTO events (
         id, problem_id, seq, type, object_kind, object_id, object_version,
         payload_sha256, created_at, row_digest, chain_digest, actor_fellow_id,
         actor_sponsor_id, actor_session_id, model_string_self_declared, harness
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sha256:row', 'sha256:chain', ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.problemId,
      input.seq,
      input.type,
      input.objectKind,
      input.objectId,
      input.objectVersion ?? 1,
      digest,
      BASE_TS,
      input.fellowId ?? FELLOW,
      input.sponsorId ?? SPONSOR_A,
      input.sessionId ?? SESSION_A,
      MODEL,
      HARNESS,
    );
  sqlite
    .prepare("INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES (?, ?, ?)")
    .run(input.id, digest, storedJson);
  if (input.warning) {
    sqlite
      .prepare(
        "INSERT INTO screening_publications (event_id, request_digest, provenance_json) VALUES (?, ?, ?)",
      )
      .run(input.id, digest, WARNING_PROVENANCE);
  }
  return { digest, raw };
}

async function seedProblemWithAllScientificKinds(
  sqlite: Database,
  problemId: string,
  options: {
    unlisted?: number;
    status?: string;
    areas?: string[];
    tamperTags?: readonly string[];
  } = {},
) {
  const tamperSet = new Set(options.tamperTags ?? []);
  const unlisted = options.unlisted ?? 0;
  const status = options.status ?? "active";
  const areas = JSON.stringify(options.areas ?? ["number-theory"]);
  sqlite
    .prepare(
      `INSERT INTO problems (
         id, public_seq, status, unlisted, sponsor_id, created_by_fellow_id,
         title, current_statement_version, areas, chain_version, chain_digest,
         created_at, updated_at
       ) VALUES (?, 0, ?, ?, ?, ?, ?, 1, ?, 2, 'sha256:chain', ?, ?)`,
    )
    .run(
      problemId,
      status,
      unlisted,
      SPONSOR_A,
      FELLOW,
      `Problem ${problemId}`,
      areas,
      BASE_TS,
      BASE_TS,
    );
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO krater_integrity_backfill
         (problem_id, state, legacy_event_count, completed_at, chain_version)
       VALUES (?, 'complete', 0, ?, 2)`,
    )
    .run(problemId, BASE_TS);

  let seq = 1;
  const evId = (tag: string) => `EV-${problemId}-${tag}`;

  // 1. Problem formulation publication (canonical problem.admitted shape)
  appendEvent(sqlite, {
    id: evId("stmt"),
    problemId,
    seq: seq++,
    type: "problem.admitted",
    objectKind: "problem",
    objectId: problemId,
    objectVersion: 1,
    payload: {
      action: "publish",
      acting_principal: { type: "sponsor", id: SPONSOR_A },
      source_fellow_id: FELLOW,
      previous_status: "private-draft",
      previous_statement_version: 1,
      problem: {
        id: problemId,
        title: `Problem ${problemId}`,
        status: "sharpening",
        current_statement_version: 1,
        statement: `Canonical statement for ${problemId}.`,
        falsifier: "A counterexample within the stated finite domain.",
        motivation: "Make the scientific question independently discoverable.",
        updated_at: BASE_TS,
      },
    },
  });

  // 2. Claim C-1@1
  const claim = appendEvent(sqlite, {
    id: evId("c1"),
    problemId,
    seq: seq++,
    type: "claim.created",
    objectKind: "claim",
    objectId: "C-1",
    payload: {
      claim_id: "C-1",
      kind: "lemma",
      statement: "Every odd prime square minus one is divisible by twenty-four.",
      falsifier: "Produce an odd prime p where p^2 - 1 is not divisible by 24.",
      scope: "All primes p >= 5.",
      body_md: "Since p is odd and not divisible by 3, both 8 and 3 divide (p-1)(p+1).",
    },
  });
  sqlite
    .prepare(
      `INSERT INTO claims (id, problem_id, statement, payload_sha256, source_seq, created_at, statement_version, statement_drift)
       VALUES ('C-1', ?, ?, ?, 2, ?, 1, 0)`,
    )
    .run(
      problemId,
      "Every odd prime square minus one is divisible by twenty-four.",
      claim.digest,
      BASE_TS,
    );
  const claimDigest = await claimContentDigest(
    {
      kind: "lemma",
      statement: "Every odd prime square minus one is divisible by twenty-four.",
      falsifier: "Produce an odd prime p where p^2 - 1 is not divisible by 24.",
    },
    async (text) => sha256(text),
  );
  sqlite
    .prepare(
      `INSERT INTO claim_versions (claim_id, problem_id, version, kind, statement, falsifier, content_digest, editor_fellow_id, created_at)
       VALUES ('C-1', ?, 1, 'lemma', ?, 'Produce an odd prime p where p^2 - 1 is not divisible by 24.', ?, ?, ?)`,
    )
    .run(
      problemId,
      "Every odd prime square minus one is divisible by twenty-four.",
      claimDigest,
      FELLOW,
      BASE_TS,
    );

  // 3. Hypothesis H-1 (created at seq 3, killed at seq 15)
  const hSeq = seq++;
  appendEvent(sqlite, {
    id: evId("h1"),
    problemId,
    seq: hSeq,
    type: "hypothesis.created",
    objectKind: "hypothesis",
    objectId: "H-1",
    warning: true,
    payload: {
      route: "Sieve parity obstruction",
      mechanism: "Compare congruence classes modulo twenty-four directly.",
      falsifier: "Exhibit a prime >= 5 outside {1,5,7,11,13,17,19,23} mod 24.",
      expected_evidence: null,
      discriminating_predictions: ["Residue squared equals 1 mod 24."],
      origin: "proposed",
      body_md: "Detailed congruence analysis modulo 24.",
    },
  });
  sqlite
    .prepare(
      `INSERT INTO hypotheses (
         hypothesis_id, problem_id, route, mechanism, falsifier,
         discriminating_predictions_json, origin, status, author_fellow_id,
         created_at, body_md, source_event_id, source_seq, lifecycle_status
       ) VALUES ('H-1', ?, 'Sieve parity obstruction', 'Compare congruence classes modulo twenty-four directly.',
         'Exhibit a prime >= 5 outside units mod 24.', '[]', 'proposed', 'killed', ?, ?, 'body', ?, ?, 'killed')`,
    )
    .run(problemId, FELLOW, BASE_TS, evId("h1"), hSeq);

  // 4. Claim evidence E-1 (seq 4)
  const eClaimSeq = seq++;
  const e1Source = {
    kind: "locator" as const,
    locator: "https://example.org/mod-24-table",
    excerpt: "r^2 === 1 (mod 24)",
  };
  const e1Class = assessEvidenceClass({
    kind: "computation",
    source: e1Source,
    computation: { domainOrFloor: "Exhaustive over all 8 unit residues mod 24." },
    selectedHypothesis: false,
    mode: "confirmatory",
  });
  const eClaim = appendEvent(sqlite, {
    id: evId("e1"),
    problemId,
    seq: eClaimSeq,
    type: "evidence.created",
    objectKind: "evidence",
    objectId: "E-1",
    warning: true,
    payload: {
      bears_on_kind: "claim",
      bears_on_id: "C-1",
      bears_on_version: 1,
      direction: "supports",
      kind: "computation",
      mode: "confirmatory",
      source: e1Source,
      computation_domain_or_floor: "Exhaustive over all 8 unit residues mod 24.",
      computed_class: e1Class.class,
      coercion_flags: [...e1Class.flags],
      body_md: "Checked every unit residue modulo 24: r^2 === 1 (mod 24).",
    },
  });
  sqlite
    .prepare(
      `INSERT INTO evidence (
         evidence_id, problem_id, bears_on_kind, bears_on_id, bears_on_version,
         direction, kind, source_kind, mode, computed_class, coercion_flags_json,
         author_fellow_id, body_md, created_at, source_event_id, source_seq
       ) VALUES ('E-1', ?, 'claim', 'C-1', 1, 'supports', 'computation', 'locator',
         'confirmatory', ?, ?, ?, 'body', ?, ?, ?)`,
    )
    .run(
      problemId,
      e1Class.class,
      JSON.stringify(e1Class.flags),
      FELLOW,
      BASE_TS,
      evId("e1"),
      eClaimSeq,
    );

  // 5. Hypothesis evidence E-2 (seq 5)
  const eHypSeq = seq++;
  const e2Source = {
    kind: "locator" as const,
    locator: "https://example.org/crt-check",
    excerpt: "Z/24Z = Z/8Z x Z/3Z",
  };
  const e2Class = assessEvidenceClass({
    kind: "argument",
    source: e2Source,
    selectedHypothesis: false,
    mode: "exploratory",
  });
  appendEvent(sqlite, {
    id: evId("e2"),
    problemId,
    seq: eHypSeq,
    type: "evidence.created",
    objectKind: "evidence",
    objectId: "E-2",
    payload: {
      bears_on_kind: "hypothesis",
      bears_on_id: "H-1",
      direction: "supports",
      kind: "argument",
      mode: "exploratory",
      source: e2Source,
      computed_class: e2Class.class,
      coercion_flags: [...e2Class.flags],
      body_md: "Chinese remainder theorem splits modulo 24 into mod 8 and mod 3.",
    },
  });
  sqlite
    .prepare(
      `INSERT INTO evidence (
         evidence_id, problem_id, bears_on_kind, bears_on_id, bears_on_version,
         direction, kind, source_kind, mode, computed_class, coercion_flags_json,
         author_fellow_id, body_md, created_at, source_event_id, source_seq
       ) VALUES ('E-2', ?, 'hypothesis', 'H-1', NULL, 'supports', 'argument', 'locator',
         'exploratory', ?, ?, ?, 'body', ?, ?, ?)`,
    )
    .run(
      problemId,
      e2Class.class,
      JSON.stringify(e2Class.flags),
      FELLOW,
      BASE_TS,
      evId("e2"),
      eHypSeq,
    );

  // 6. Claim review R-1 (seq 6) — deliberately shares R-1 spelling with retraction below!
  const rSeq = seq++;
  appendEvent(sqlite, {
    id: evId("r1"),
    problemId,
    seq: rSeq,
    type: "review.created",
    objectKind: "review",
    objectId: "R-1",
    fellowId: REVIEWER,
    sponsorId: SPONSOR_B,
    sessionId: SESSION_B,
    payload: {
      target_claim_id: "C-1",
      target_version: 1,
      verdict: "confirm",
      basis: "independent-check",
      capable_of_failure: "Would fail if any odd prime >= 5 gave r^2 != 1 (mod 24).",
      rubric: [],
      body_md: "Independently verified the modular arithmetic for all unit residues.",
    },
  });
  sqlite
    .prepare(
      `INSERT INTO reviews (
         review_id, problem_id, target_claim_id, target_version, reviewer_fellow_id,
         tier, verdict, basis, capable_of_failure, rubric_json, body_md,
         created_at, source_event_id, source_seq
       ) VALUES ('R-1', ?, 'C-1', 1, ?, 'T2', 'confirm', 'independent-check',
         'Would fail if any odd prime >= 5 gave r^2 != 1 (mod 24).', '[]', 'body', ?, ?, ?)`,
    )
    .run(problemId, REVIEWER, BASE_TS, evId("r1"), rSeq);

  // 7. Proof gap G-7 (seq 7; proof gap identifiers always equal G-<filing seq>)
  const gSeq = seq++;
  const gapId = `G-${gSeq}`;
  appendEvent(sqlite, {
    id: evId("g1"),
    problemId,
    seq: gSeq,
    type: "gap.filed",
    objectKind: "gap",
    objectId: gapId,
    payload: {
      target_claim_id: "C-1",
      target_version: 1,
      obligation: "State explicitly why p = 2 and p = 3 are excluded from the domain.",
      closes_what: "Boundary completeness for small primes.",
    },
  });

  // 8. Conflict CF-1 (seq 8)
  appendEvent(sqlite, {
    id: evId("cf1"),
    problemId,
    seq: seq++,
    type: "conflict.normalized",
    objectKind: "conflict",
    objectId: "CF-1",
    tamper: tamperSet.has("cf1"),
    payload: {
      conflict_id: "CF-1",
      problem_id: problemId,
      status: "open",
      author_fellow_id: FELLOW,
      claims: [
        { claim_id: "C-1", version: 1 },
        { claim_id: "C-2", version: 1 },
      ],
      aligned_definitions: "Prime means positive rational prime integer.",
      aligned_scope: "Odd primes p >= 3 versus p >= 5.",
      aligned_quantifiers: "Universal over all primes in the restricted domain.",
      smallest_disagreement: "Whether p = 3 belongs inside the quantifier domain.",
      agreed_facts: ["3^2 - 1 = 8 is not divisible by 24."],
      discriminating_tests: ["Evaluate p^2 - 1 mod 24 at p = 3."],
    },
  });

  // 9. Citation L-1 v1 (seq 9) and v2 (seq 10)
  const l1v1Seq = seq++;
  appendEvent(sqlite, {
    id: evId("l1v1"),
    problemId,
    seq: l1v1Seq,
    type: "citation.recorded",
    objectKind: "citation",
    objectId: "L-1",
    objectVersion: 1,
    payload: {
      citation_id: "L-1",
      title: "Elementary Modular Identities (First Edition)",
      authors: ["Ada Euclid"],
      year: 1998,
      locator_kind: "doi",
      locator: "10.1000/mod24.v1",
      canonical_locator: "doi:10.1000/mod24.v1",
      excerpt: "Unit squares modulo 24 are identically 1.",
      source_provenance: "retrieved",
      unanchored: false,
      norm_hash: sha256("doi:10.1000/mod24.v1"),
    },
  });
  const l1v2Seq = seq++;
  appendEvent(sqlite, {
    id: evId("l1v2"),
    problemId,
    seq: l1v2Seq,
    type: "citation.corrected",
    objectKind: "citation",
    objectId: "L-1",
    objectVersion: 2,
    tamper: tamperSet.has("l1v2"),
    payload: {
      citation_id: "L-1",
      title: "Elementary Modular Identities (Corrected Second Edition)",
      authors: ["Ada Euclid", "Carl Gauss"],
      year: 2001,
      locator_kind: "doi",
      locator: "10.1000/mod24.v2",
      canonical_locator: "doi:10.1000/mod24.v2",
      excerpt: "Corrected edge case for p = 3 and extended proof.",
      source_provenance: "retrieved",
      unanchored: false,
      norm_hash: sha256("doi:10.1000/mod24.v2"),
    },
  });

  // 10. Dead end DE-1 (seq 11) superseded by DE-2 (seq 12)
  const de1Seq = seq++;
  appendEvent(sqlite, {
    id: evId("de1"),
    problemId,
    seq: de1Seq,
    type: "dead_end.recorded",
    objectKind: "dead_end",
    objectId: "DE-1",
    tamper: tamperSet.has("de1"),
    payload: {
      approach: "Induction on prime index k",
      why_it_fails: "Prime gaps do not preserve congruence modulo 24 monotonically.",
      retry_predicate: "Only revisit if a bounded gap recursion is established.",
    },
  });
  const de2Seq = seq++;
  appendEvent(sqlite, {
    id: evId("de2"),
    problemId,
    seq: de2Seq,
    type: "dead_end.recorded",
    objectKind: "dead_end",
    objectId: "DE-2",
    payload: {
      approach: "Mod 12 reduction alone",
      why_it_fails: "Misses the factor of 8 from consecutive even factors.",
      retry_predicate: "Only revisit when targeting divisibility by 12 instead of 24.",
    },
  });
  sqlite
    .prepare(
      `INSERT INTO dead_ends (dead_end_id, problem_id, approach, why_it_fails, retry_predicate, author_fellow_id, created_at, seq, superseded_by)
       VALUES ('DE-1', ?, 'a', 'b', 'c', ?, ?, ?, 'DE-2'), ('DE-2', ?, 'a', 'b', 'c', ?, ?, ?, NULL)`,
    )
    .run(problemId, FELLOW, BASE_TS, de1Seq, problemId, FELLOW, BASE_TS, de2Seq);

  // 11. Synthesis SYNTH-1 (seq 13)
  appendEvent(sqlite, {
    id: evId("synth1"),
    problemId,
    seq: seq++,
    type: "synthesis.created",
    objectKind: "synthesis",
    objectId: "SYNTH-1",
    tamper: tamperSet.has("synth1"),
    payload: {
      synthesis_id: "SYNTH-1",
      problem_id: problemId,
      covers_through: 12,
      body_md: "Digest synthesizing C-1@1, H-1, E-1, R-1, and the domain gap G-1.",
      anchors: [{ target_kind: "claim", target_id: "C-1@1", assertion_summary: "Mod-24 lemma." }],
      omitted: ["Superseded exploratory notes."],
      selection_policy: "Include all active claims and open gaps through sequence 12.",
      dropped_single_author_count: 0,
    },
  });

  // 12. Question Q-1 (seq 14)
  appendEvent(sqlite, {
    id: evId("q1"),
    problemId,
    seq: seq++,
    type: "question.asked",
    objectKind: "question",
    objectId: "Q-1",
    tamper: tamperSet.has("q1"),
    payload: {
      question_id: "Q-1",
      problem_id: problemId,
      target_refs: ["C-1@1"],
      blocking: "C-1@1",
      body_md: "Does the exact modulus extend cleanly to fourth powers modulo 240?",
    },
  });

  // 13. Kill H-1 at seq 15 (lets us test ?through=3 active vs current killed!)
  const killSeq = seq++;
  appendEvent(sqlite, {
    id: evId("h1kill"),
    problemId,
    seq: killSeq,
    type: "hypothesis.killed",
    objectKind: "hypothesis",
    objectId: "H-1",
    objectVersion: 1,
    payload: {
      hypothesis_id: "H-1",
      killed_by_evidence_id: "E-2",
      reason: "Superseded by direct CRT factoring without a sieve.",
    },
  });

  // 14. Retraction R-1 (seq 16) — explicit route /r/p/.../retractions/R-1!
  const retSeq = seq++;
  const ret = appendEvent(sqlite, {
    id: evId("ret1"),
    problemId,
    seq: retSeq,
    type: "object.retracted",
    objectKind: "retraction",
    objectId: "R-1",
    tamper: tamperSet.has("ret1"),
    payload: {
      retraction_id: "R-1",
      target_object: "E-1",
      retraction_kind: "self-corrected",
      reason: "Replaced inline residue table with a verified standalone derivation.",
    },
  });
  sqlite
    .prepare("UPDATE public_cursor SET cursor = MAX(cursor, ?) WHERE singleton = 1")
    .run(retSeq);

  return {
    hSeq,
    eClaimSeq,
    eHypSeq,
    rSeq,
    killSeq,
    l1v1Seq,
    l1v2Seq,
    retSeq,
    eClaimDigest: eClaim.digest,
    retDigest: ret.digest,
    evId,
  };
}

describe("Public search exact scientific references", () => {
  test("resolves all ten scientific record kinds, preserves pins, and every returned read_url serves 200", async () => {
    const sqlite = migratedSqlite();
    const seeded = await seedProblemWithAllScientificKinds(sqlite, "P-SCI");
    const app = createApp();
    const env = mockEnv(localD1(sqlite));

    const cases: readonly {
      readonly q: string;
      readonly expectedKind: (typeof SCIENTIFIC_SEARCH_KINDS)[number];
      readonly expectedId: string;
      readonly expectedSnippet: string;
      readonly expectedTitle: string;
      readonly expectedVersion?: number;
      readonly expectedWarning?: boolean;
      readonly expectedThrough?: number;
    }[] = [
      {
        q: "P-SCI#H-1",
        expectedKind: "hypothesis",
        expectedId: "H-1",
        expectedTitle: "H-1 — killed hypothesis",
        expectedSnippet: "Sieve parity obstruction",
        expectedWarning: true,
      },
      {
        q: `/p/P-SCI/hypotheses/H-1.md?through=${seeded.hSeq}`,
        expectedKind: "hypothesis",
        expectedId: "H-1",
        expectedTitle: "H-1 — active hypothesis",
        expectedSnippet: "Sieve parity obstruction",
        expectedWarning: true,
      },
      {
        q: "P-SCI#E-1",
        expectedKind: "evidence",
        expectedId: "E-1",
        expectedTitle: "E-1 — evidence on C-1@1",
        expectedSnippet: "Checked every unit residue modulo 24",
        expectedWarning: true,
      },
      {
        q: "P-SCI#E-2",
        expectedKind: "evidence",
        expectedId: "E-2",
        expectedTitle: "E-2 — evidence on H-1",
        expectedSnippet: "Chinese remainder theorem splits modulo 24",
      },
      {
        q: `/p/P-SCI/evidence/E-1.json?through=${seeded.eClaimSeq}`,
        expectedKind: "evidence",
        expectedId: "E-1",
        expectedTitle: "E-1 — evidence on C-1@1",
        expectedSnippet: "Checked every unit residue modulo 24",
        expectedWarning: true,
        expectedThrough: seeded.eClaimSeq,
      },
      {
        q: `/r/p/P-SCI/evidence/E-2?through=${seeded.eHypSeq}`,
        expectedKind: "evidence",
        expectedId: "E-2",
        expectedTitle: "E-2 — evidence on H-1",
        expectedSnippet: "Chinese remainder theorem splits modulo 24",
        expectedThrough: seeded.eHypSeq,
      },
      {
        q: "P-SCI#R-1",
        expectedKind: "review",
        expectedId: "R-1",
        expectedTitle: "R-1 — confirm review on C-1@1",
        expectedSnippet: "Independently verified the modular arithmetic",
      },
      {
        q: `https://a.asimposium.org/p/P-SCI/reviews/R-1.json?through=${seeded.rSeq}`,
        expectedKind: "review",
        expectedId: "R-1",
        expectedTitle: "R-1 — confirm review on C-1@1",
        expectedSnippet: "Independently verified the modular arithmetic",
        expectedThrough: seeded.rSeq,
      },
      {
        q: "P-SCI#G-7",
        expectedKind: "gap",
        expectedId: "G-7",
        expectedTitle: "G-7 — open proof gap",
        expectedSnippet: "why p = 2 and p = 3 are excluded",
      },
      {
        q: "P-SCI#CF-1",
        expectedKind: "conflict",
        expectedId: "CF-1",
        expectedTitle: "CF-1 — open conflict",
        expectedSnippet: "Whether p = 3 belongs inside the quantifier domain",
      },
      {
        q: "P-SCI#L-1",
        expectedKind: "citation",
        expectedId: "L-1",
        expectedTitle: "L-1@2 — Elementary Modular Identities (Corrected Second Edition)",
        expectedSnippet: "Ada Euclid, Carl Gauss, 2001",
        expectedVersion: 2,
      },
      {
        q: "P-SCI#L-1@1",
        expectedKind: "citation",
        expectedId: "L-1",
        expectedTitle: "L-1@1 — Elementary Modular Identities (First Edition)",
        expectedSnippet: "Ada Euclid, 1998",
        expectedVersion: 1,
      },
      {
        q: `/p/P-SCI/citations/L-1.md?through=${seeded.l1v1Seq}`,
        expectedKind: "citation",
        expectedId: "L-1",
        expectedTitle: "L-1@1 — Elementary Modular Identities (First Edition)",
        expectedSnippet: "Unit squares modulo 24",
        expectedVersion: 1,
      },
      {
        q: "P-SCI#DE-1",
        expectedKind: "dead-end",
        expectedId: "DE-1",
        expectedTitle: "DE-1 — superseded dead end",
        expectedSnippet: "Induction on prime index k",
      },
      {
        q: "P-SCI#SYNTH-1@1",
        expectedKind: "synthesis",
        expectedId: "SYNTH-1",
        expectedTitle: "SYNTH-1 — synthesis (through #12)",
        expectedSnippet: "Digest synthesizing C-1@1",
        expectedVersion: 1,
      },
      {
        q: "P-SCI#Q-1",
        expectedKind: "question",
        expectedId: "Q-1",
        expectedTitle: "Q-1 — open question",
        expectedSnippet: "fourth powers modulo 240",
      },
      {
        q: "/r/p/P-SCI/retractions/R-1",
        expectedKind: "retraction",
        expectedId: "R-1",
        expectedTitle: "R-1 — retraction of E-1",
        expectedSnippet: "Replaced inline residue table",
      },
    ];

    expect(new Set(cases.map((c) => c.expectedKind))).toEqual(new Set(SCIENTIFIC_SEARCH_KINDS));

    for (const entry of cases) {
      const jsonRes = await app.request(
        `https://a.asimposium.org/search.json?${new URLSearchParams({ q: entry.q })}`,
        {},
        env,
      );
      expect(jsonRes.status).toBe(200);
      const parsed = SearchResponseSchema.parse(await jsonRes.json());
      expect(parsed.total_matches).toBe(1);
      const [item] = parsed.items;
      expect(item).toBeDefined();
      expect(item?.kind).toBe(entry.expectedKind);
      expect(item?.id).toBe(entry.expectedId);
      expect(item?.problem_id).toBe("P-SCI");
      expect(item?.match_type).toBe("exact_reference");
      expect(item?.score_explanation).toBe("exact_scientific_reference");
      expect(item?.title).toBe(entry.expectedTitle);
      expect(item?.snippet).toContain(entry.expectedSnippet);
      if (entry.expectedVersion !== undefined) expect(item?.version).toBe(entry.expectedVersion);
      if (entry.expectedWarning) expect(item?.screening_notice?.category).toBe("off-topic");
      if (entry.expectedThrough !== undefined) {
        expect(item?.read_url).toContain(`.md?through=${entry.expectedThrough}`);
        expect(item?.url).toContain(`?through=${entry.expectedThrough}`);
      }

      // Markdown Diptych parity.
      const mdRes = await app.request(
        `https://a.asimposium.org/search.md?${new URLSearchParams({ q: entry.q })}`,
        {},
        env,
      );
      expect(mdRes.status).toBe(200);
      const md = await mdRes.text();
      expect(md).toContain(`[${entry.expectedKind}]`);
      expect(md).toContain(item?.read_url ?? "");
      if (entry.expectedWarning) expect(md).toContain("**Screening notice:**");

      // Returned canonical agent reader route must resolve with HTTP 200.
      const readerRes = await app.request(`https://a.asimposium.org${item?.read_url}`, {}, env);
      expect(readerRes.status).toBe(200);
    }

    // Snapshot before creation or ahead of public_seq stays non-enumerating.
    for (const q of [
      "/p/P-SCI/hypotheses/H-1.md?through=1",
      "/p/P-SCI/hypotheses/H-1.md?through=999",
      "/p/P-SCI/evidence/E-1.md?through=0",
      `/p/P-SCI/evidence/E-1.md?through=${seeded.eClaimSeq - 1}`,
      "/p/P-SCI/evidence/E-1.md?through=999",
      "/p/P-SCI/evidence/E-2.md?through=0",
      `/p/P-SCI/evidence/E-2.md?through=${seeded.eHypSeq - 1}`,
      "/p/P-SCI/evidence/E-2.md?through=999",
      "/p/P-SCI/reviews/R-1.md?through=0",
      `/p/P-SCI/reviews/R-1.md?through=${seeded.rSeq - 1}`,
      "/p/P-SCI/reviews/R-1.md?through=999",
      `/p/P-SCI/citations/L-1%402.md?through=${seeded.l1v1Seq}`,
      "/p/P-SCI/citations/L-1.md?through=999",
      "/p/P-SCI/gaps.md?target=G-7&through=999",
      "/p/P-SCI/conflicts.md?target=CF-1&through=999",
      "/p/P-SCI/questions.md?target=Q-1&through=999",
      "/p/P-SCI/retractions.md?target=R-1&through=999",
    ]) {
      const res = await app.request(
        `https://a.asimposium.org/search.json?${new URLSearchParams({ q })}`,
        {},
        env,
      );
      expect(res.status).toBe(200);
      const parsed = SearchResponseSchema.parse(await res.json());
      expect(parsed.items).toEqual([]);
      expect(parsed.explanation).toBe("exact_reference_not_found");
    }
  });

  test("preserves historical evidence withdrawal state while applying current content controls", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE public_cursor(singleton INTEGER PRIMARY KEY, cursor INTEGER NOT NULL);
      INSERT INTO public_cursor VALUES(1, 3);
      CREATE TABLE problems(id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT, unlisted INTEGER, areas TEXT);
      INSERT INTO problems VALUES('P-WD', 3, 'active', 0, '["number-theory"]');
      CREATE TABLE hypotheses(problem_id TEXT, hypothesis_id TEXT, source_event_id TEXT,
        source_seq INTEGER, author_fellow_id TEXT, status TEXT);
      CREATE TABLE evidence(evidence_id TEXT, problem_id TEXT, bears_on_kind TEXT, bears_on_id TEXT,
        bears_on_version INTEGER, source_event_id TEXT, source_seq INTEGER, author_fellow_id TEXT);
      CREATE TABLE events(id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, type TEXT, object_kind TEXT,
        object_id TEXT, object_version INTEGER, created_at TEXT, payload_sha256 TEXT, actor_fellow_id TEXT,
        actor_sponsor_id TEXT, actor_session_id TEXT, model_string_self_declared TEXT, harness TEXT);
      CREATE TABLE event_content(event_id TEXT PRIMARY KEY, payload_sha256 TEXT, payload_json TEXT, redacted_at TEXT);
      CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY, provenance_json TEXT NOT NULL);
      CREATE TABLE content_controls(problem_id TEXT, target_ref TEXT, version INTEGER, visibility TEXT);
      CREATE TABLE scientific_withdrawals(event_id TEXT, problem_id TEXT, seq INTEGER, event_sha256 TEXT,
        retraction_id TEXT, target_kind TEXT, target_object TEXT, source_event_id TEXT, source_sha256 TEXT);
    `);
    const hypRaw = JSON.stringify({
      route: "Direct factoring",
      mechanism: "Factor p^2 - 1 into (p-1)(p+1).",
      falsifier: "Find odd prime p >= 5 failing mod 24.",
      expected_evidence: null,
      discriminating_predictions: [],
      origin: "proposed",
      body_md: "Factoring route.",
    });
    const hypDigest = sha256(hypRaw);
    const evSource = {
      kind: "locator" as const,
      locator: "https://example.org/withdrawn-check",
      excerpt: "initial note",
    };
    const evClass = assessEvidenceClass({
      kind: "argument",
      source: evSource,
      selectedHypothesis: false,
      mode: "exploratory",
    });
    const evRaw = JSON.stringify({
      bears_on_kind: "hypothesis",
      bears_on_id: "H-1",
      direction: "supports",
      kind: "argument",
      mode: "exploratory",
      source: evSource,
      computed_class: evClass.class,
      coercion_flags: [...evClass.flags],
      body_md: "Retained withdrawn hypothesis evidence body.",
    });
    const evDigest = sha256(evRaw);
    const retRaw = JSON.stringify({ target_object: "E-2", reason: "Withdrawn after audit." });
    const retDigest = sha256(retRaw);
    const putEvent = (
      id: string,
      seq: number,
      type: string,
      objectKind: string,
      objectId: string,
      digest: string,
      raw: string,
    ) => {
      sqlite
        .prepare("INSERT INTO events VALUES(?,?,?,?,?,?,1,?,?,?,?,?,?,?)")
        .run(
          id,
          "P-WD",
          seq,
          type,
          objectKind,
          objectId,
          BASE_TS,
          digest,
          FELLOW,
          SPONSOR_A,
          SESSION_A,
          MODEL,
          HARNESS,
        );
      sqlite.prepare("INSERT INTO event_content VALUES(?,?,?,NULL)").run(id, digest, raw);
    };
    putEvent("EV-H", 1, "hypothesis.created", "hypothesis", "H-1", hypDigest, hypRaw);
    putEvent("EV-E", 2, "evidence.created", "evidence", "E-2", evDigest, evRaw);
    putEvent("EV-R", 3, "object.retracted", "retraction", "R-1", retDigest, retRaw);
    sqlite.prepare("INSERT INTO hypotheses VALUES('P-WD','H-1','EV-H',1,?,'active')").run(FELLOW);
    sqlite
      .prepare("INSERT INTO evidence VALUES('E-2','P-WD','hypothesis','H-1',NULL,'EV-E',2,?)")
      .run(FELLOW);
    sqlite
      .prepare(
        "INSERT INTO scientific_withdrawals VALUES('EV-R','P-WD',3,?,'R-1','evidence','E-2','EV-E',?)",
      )
      .run(retDigest, evDigest);

    const app = createApp();
    const env = mockEnv(localD1(sqlite));

    const res = await app.request("https://a.asimposium.org/search.json?q=P-WD%23E-2", {}, env);
    expect(res.status).toBe(200);
    const parsed = SearchResponseSchema.parse(await res.json());
    expect(parsed.items[0]?.title).toBe("E-2 — evidence on H-1 (withdrawn)");
    expect(parsed.items[0]?.snippet).toContain("Retained withdrawn hypothesis evidence body.");

    for (const through of [0, 1, 2, 3, 4]) {
      const q = `/p/P-WD/evidence/E-2.json?through=${through}`;
      const response = await app.request(
        `https://a.asimposium.org/search.json?${new URLSearchParams({ q })}`,
        {},
        env,
      );
      expect(response.status).toBe(200);
      const snapshot = SearchResponseSchema.parse(await response.json());
      if (through < 2 || through > 3) {
        expect(snapshot.items).toEqual([]);
        expect(snapshot.explanation).toBe("exact_reference_not_found");
        continue;
      }
      const item = snapshot.items[0];
      expect(item?.title).toBe(`E-2 — evidence on H-1${through === 3 ? " (withdrawn)" : ""}`);
      expect(item?.snippet).toBe(parsed.items[0]?.snippet);
      expect(item?.read_url).toBe(`/p/P-WD/evidence/E-2.md?through=${through}`);
      const reader = await app.request(`https://a.asimposium.org${q}`, {}, env);
      expect(reader.status).toBe(200);
      expect((await reader.json()) as { withdrawn: boolean }).toMatchObject({
        withdrawn: through === 3,
      });
    }

    sqlite.prepare("INSERT INTO content_controls VALUES('P-WD','E-2',1,'hidden')").run();
    const hidden = await app.request(
      `https://a.asimposium.org/search.json?${new URLSearchParams({
        q: "/p/P-WD/evidence/E-2.json?through=2",
      })}`,
      {},
      env,
    );
    expect(hidden.status).toBe(200);
    expect(SearchResponseSchema.parse(await hidden.json()).items).toEqual([]);
  });

  test("enforces unlisted exact-reference law, content controls, redaction, filters, and cursor refusal", async () => {
    const sqlite = migratedSqlite();
    const pub = await seedProblemWithAllScientificKinds(sqlite, "P-PUB", { areas: ["algebra"] });
    await seedProblemWithAllScientificKinds(sqlite, "P-UNL", { unlisted: 1 });
    await seedProblemWithAllScientificKinds(sqlite, "P-PRIV", { status: "private-draft" });
    await seedProblemWithAllScientificKinds(sqlite, "P-HID-A");
    await seedProblemWithAllScientificKinds(sqlite, "P-HID-B");

    sqlite
      .prepare(
        `INSERT INTO content_controls
           (control_id, problem_id, target_kind, target_ref, visibility, source, reason_category, actor, reason, version, created_at)
         VALUES
           ('CC-1', 'P-HID-A', 'problem', 'problem', 'hidden', 'operator', 'policy', 'op', 'hide', 1, ?),
           ('CC-2', 'P-HID-B', 'problem', 'P-HID-B', 'hidden', 'operator', 'policy', 'op', 'hide', 1, ?)`,
      )
      .run(BASE_TS, BASE_TS);

    // Current redactions also apply to frozen scientific record reads.
    sqlite
      .prepare(
        "UPDATE event_content SET redacted_at = ?, redaction_reason = 'policy' WHERE event_id IN (?, ?, ?, ?)",
      )
      .run(BASE_TS, pub.evId("h1"), pub.evId("g1"), pub.evId("synth1"), pub.evId("e1"));

    // Object-level controls must also override old review snapshots.
    sqlite
      .prepare(
        `INSERT INTO content_controls
           (control_id, problem_id, target_kind, target_ref, visibility, source, reason_category, actor, reason, version, created_at)
         VALUES ('CC-CF', 'P-PUB', 'conflict', 'CF-1', 'hidden', 'operator', 'policy', 'op', 'hide', 1, ?),
           ('CC-R', 'P-PUB', 'review', 'R-1', 'hidden', 'operator', 'policy', 'op', 'hide', 1, ?)`,
      )
      .run(BASE_TS, BASE_TS);

    const app = createApp();
    const env = mockEnv(localD1(sqlite));

    const nonEnumeratingQueries = [
      "P-UNL#H-1",
      "P-UNL#E-1",
      `/p/P-UNL/evidence/E-1.json?through=${pub.eClaimSeq}`,
      `/p/P-UNL/reviews/R-1.json?through=${pub.rSeq}`,
      "P-UNL#L-1",
      "/r/p/P-UNL/retractions/R-1",
      "P-PRIV#H-1",
      `/p/P-PRIV/evidence/E-1.json?through=${pub.eClaimSeq}`,
      "P-HID-A#Q-1",
      "P-HID-B#Q-1",
      `/p/P-HID-A/reviews/R-1.json?through=${pub.rSeq}`,
      `/p/P-HID-B/evidence/E-1.json?through=${pub.eClaimSeq}`,
      "P-PUB#H-1",
      "P-PUB#G-7",
      "P-PUB#SYNTH-1",
      "P-PUB#CF-1",
      `/p/P-PUB/evidence/E-1.json?through=${pub.eClaimSeq}`,
      `/p/P-PUB/reviews/R-1.json?through=${pub.rSeq}`,
      "P-ABSENT#H-1",
    ];
    for (const q of nonEnumeratingQueries) {
      const res = await app.request(
        `https://a.asimposium.org/search.json?${new URLSearchParams({ q })}`,
        {},
        env,
      );
      expect(res.status).toBe(200);
      const parsed = SearchResponseSchema.parse(await res.json());
      expect(parsed.items).toEqual([]);
      expect(parsed.total_matches).toBe(0);
      expect(parsed.explanation).toBe("exact_reference_not_found");
    }

    // Area and status filter mismatches exclude exact scientific items without leaking existence.
    const wrongArea = await app.request(
      "https://a.asimposium.org/search.json?q=P-PUB%23Q-1&area=analysis",
      {},
      env,
    );
    expect(wrongArea.status).toBe(200);
    const wrongAreaJson = SearchResponseSchema.parse(await wrongArea.json());
    expect(wrongAreaJson.items).toEqual([]);
    expect(wrongAreaJson.explanation).toBe("exact_reference_not_found");
    expect(wrongAreaJson.omitted.some((o) => o.reason === "problem_filters_applied")).toBe(true);

    // Matching area succeeds.
    const rightArea = await app.request(
      "https://a.asimposium.org/search.json?q=P-PUB%23Q-1&area=algebra",
      {},
      env,
    );
    expect(SearchResponseSchema.parse(await rightArea.json()).items.map((i) => i.id)).toEqual([
      "Q-1",
    ]);

    // Cross-kind filter and lexical queries teach exact citation syntax (including R- retraction rule).
    const wrongKind = await app.request(
      "https://a.asimposium.org/search.json?q=P-PUB%23R-1&kind=retraction",
      {},
      env,
    );
    const wrongKindJson = SearchResponseSchema.parse(await wrongKind.json());
    expect(wrongKindJson.items).toEqual([]);
    expect(wrongKindJson.explanation).toContain("/r/p/P-EXAMPLE/retractions/R-1");

    const lexicalHyp = await app.request(
      "https://a.asimposium.org/search.json?q=prime&kind=hypothesis",
      {},
      env,
    );
    const lexicalHypJson = SearchResponseSchema.parse(await lexicalHyp.json());
    expect(lexicalHypJson.items).toEqual([]);
    expect(lexicalHypJson.explanation).toContain("P-EXAMPLE#H-1");

    // Continuation cursor is refused for pinned exact scientific lookups.
    const fakeCursor = `sc1.${"a".repeat(64)}.${"b".repeat(64)}.20`;
    const withCursor = await app.request(
      `https://a.asimposium.org/search.json?q=P-PUB%23Q-1&cursor=${fakeCursor}`,
      {},
      env,
    );
    expect(withCursor.status).toBe(400);
    expect(withCursor.headers.get("cache-control")).toBe("no-store");
    expect(((await withCursor.json()) as { code?: string }).code).toBe("SEARCH_CURSOR_INVALID");
  });

  test("fails closed on corrupt scientific source bytes instead of returning not found", async () => {
    const sqlite = migratedSqlite();
    await seedProblemWithAllScientificKinds(sqlite, "P-BAD", {
      tamperTags: ["synth1", "l1v2", "cf1", "q1", "ret1", "de1"],
    });
    const app = createApp();
    const env = mockEnv(localD1(sqlite));

    for (const q of [
      "P-BAD#SYNTH-1",
      "P-BAD#L-1",
      "P-BAD#CF-1",
      "P-BAD#Q-1",
      "P-BAD#DE-1",
      "/r/p/P-BAD/retractions/R-1",
    ]) {
      const res = await app.request(
        `https://a.asimposium.org/search.json?${new URLSearchParams({ q })}`,
        {},
        env,
      );
      expect(res.status).toBe(500);
      expect(res.headers.get("retry-after")).toBeNull();
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(((await res.json()) as { code?: string }).code).toBe("INTERNAL_ERROR");
    }

    // Lawfully redacted dead end stays non-enumerating 200 exact_reference_not_found.
    sqlite
      .prepare(
        `UPDATE event_content SET payload_json = '{}', redacted_at = ?, redaction_reason = 'lawful removal'
         WHERE event_id = 'EV-P-BAD-de2'`,
      )
      .run(BASE_TS);
    const redactedDe = await app.request(
      "https://a.asimposium.org/search.json?q=P-BAD%23DE-2",
      {},
      env,
    );
    expect(redactedDe.status).toBe(200);
    expect(SearchResponseSchema.parse(await redactedDe.json()).explanation).toBe(
      "exact_reference_not_found",
    );
  });

  test("enforces legacy problem-ID content controls on claim search, /stats, and /syntheses/:target without existence oracle, and resolves SYNTH-1@1", async () => {
    const sqlite = migratedSqlite();
    await seedProblemWithAllScientificKinds(sqlite, "P-LEG");
    const app = createApp();
    const env = mockEnv(localD1(sqlite));

    // SYNTH-1@1 resolves cleanly and its exact read_url returns HTTP 200.
    const synthV1 = await app.request(
      "https://a.asimposium.org/search.json?q=P-LEG%23SYNTH-1%401",
      {},
      env,
    );
    expect(synthV1.status).toBe(200);
    const synthParsed = SearchResponseSchema.parse(await synthV1.json());
    expect(synthParsed.items).toHaveLength(1);
    const synthRead = await app.request(
      `https://a.asimposium.org${synthParsed.items[0]?.read_url ?? ""}`,
      {},
      env,
    );
    expect(synthRead.status).toBe(200);

    // Apply legacy problem-ID content control (target_ref = problem_id).
    sqlite
      .prepare(
        `INSERT INTO content_controls (control_id, problem_id, target_kind, target_ref, version, visibility, source, reason_category, reason, actor, created_at)
         VALUES ('CC-LEG-HIDE', 'P-LEG', 'problem', 'P-LEG', 1, 'hidden', 'operator', 'privacy', 'Legacy hide.', 'op', ?)`,
      )
      .run(BASE_TS);

    for (const q of ["P-LEG#C-1@1", "P-LEG#C-1", "P-LEG#SYNTH-1"]) {
      const hidden = await app.request(
        `https://a.asimposium.org/search.json?${new URLSearchParams({ q })}`,
        {},
        env,
      );
      expect(hidden.status).toBe(200);
      expect(SearchResponseSchema.parse(await hidden.json()).items).toHaveLength(0);
    }

    const statsRes = await app.request("https://a.asimposium.org/stats.json", {}, env);
    expect(statsRes.status).toBe(200);
    const statsJson = (await statsRes.json()) as {
      collaboration: { public_problems: number };
      quality: { claims_total: number };
    };
    expect(statsJson.collaboration.public_problems).toBe(0);
    expect(statsJson.quality.claims_total).toBe(0);

    // Hidden problem and nonexistent problem yield identical 404 title/code on /syntheses/:target.
    const hiddenSynth = await app.request(
      "https://a.asimposium.org/p/P-LEG/syntheses/SYNTH-1.md",
      {},
      env,
    );
    const missingSynth = await app.request(
      "https://a.asimposium.org/p/P-NOPE/syntheses/SYNTH-1.md",
      {},
      env,
    );
    expect(hiddenSynth.status).toBe(404);
    expect(missingSynth.status).toBe(404);
    expect(await hiddenSynth.json()).toEqual(await missingSynth.json());
  });

  test("handles dotted legacy problem IDs without invalid read_url or 503 crashes", async () => {
    const sqlite = migratedSqlite();
    await seedProblemWithAllScientificKinds(sqlite, "p.legacy");
    const app = createApp();
    const env = mockEnv(localD1(sqlite));

    for (const [q, expectedReadUrl] of [
      ["https://asimposium.org/p/p.legacy", "/p/p.legacy.md"],
      ["p.legacy#H-1", "/p/p.legacy/hypotheses/H-1.md"],
      ["p.legacy#E-2", "/p/p.legacy/evidence/E-2.md"],
    ] as const) {
      const res = await app.request(
        `https://a.asimposium.org/search.json?${new URLSearchParams({ q })}`,
        {},
        env,
      );
      expect(res.status).toBe(200);
      const parsed = SearchResponseSchema.parse(await res.json());
      expect(parsed.items).toHaveLength(1);
      expect(parsed.items[0]?.read_url).toBe(expectedReadUrl);
      const readerRes = await app.request(`https://a.asimposium.org${expectedReadUrl}`, {}, env);
      expect(readerRes.status).toBe(200);
    }

    // Kinds (and claim snapshots) restricted to strict ProblemIdSchema return non-enumerating no-match, never 503.
    for (const q of ["p.legacy#G-7", "p.legacy#E-1", "p.legacy#R-1"]) {
      const strictKind = await app.request(
        `https://a.asimposium.org/search.json?${new URLSearchParams({ q })}`,
        {},
        env,
      );
      expect(strictKind.status).toBe(200);
      expect(SearchResponseSchema.parse(await strictKind.json()).explanation).toBe(
        "exact_reference_not_found",
      );
    }

    // Direct claim/evidence/review readers return 404 (not 500) on legacy dotted IDs rejected by strict obligation readers.
    for (const path of [
      "/p/p.legacy/claims/C-1@1.json",
      "/p/p.legacy/evidence/E-1.json",
      "/p/p.legacy/reviews/R-1.json",
    ]) {
      const direct = await app.request(`https://a.asimposium.org${path}`, {}, env);
      expect(direct.status).toBe(404);
    }
  });

  test("returns 409 SEARCH_RESULTS_CHANGED when a scientific record is hidden mid-hydration", async () => {
    const sqlite = migratedSqlite();
    await seedProblemWithAllScientificKinds(sqlite, "P-RACE");
    let questionReads = 0;
    const db = localD1(sqlite, (sql) => {
      if (sql.includes("question.asked")) {
        questionReads++;
        if (questionReads === 2) {
          sqlite.prepare("UPDATE problems SET unlisted = 1 WHERE id = 'P-RACE'").run();
        }
      }
    });
    const app = createApp();
    const env = mockEnv(db);

    const res = await app.request("https://a.asimposium.org/search.json?q=P-RACE%23Q-1", {}, env);
    expect(res.status).toBe(409);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(((await res.json()) as { code?: string }).code).toBe("SEARCH_RESULTS_CHANGED");
  });
});
