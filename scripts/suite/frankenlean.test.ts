import { expect, test } from "bun:test";
import {
  canonicalJson,
  EvidenceRequestSchema,
  GroundedFalsificationCheckSchema,
  ReviewRequestSchema,
} from "@asimposium/contracts";
import { FORMAL_RECORDS_SCHEMA_ID } from "@asimposium/contracts/formal-records";
import {
  FRICTION_WORK_FORMAT,
  frictionEvidenceRequest,
} from "@asimposium/contracts/formalization-friction";
import { evidencePayload, reviewPayload } from "../../apps/wire/src/ledger/publication-payload.ts";
import {
  JudgeOutput,
  LEAN_PIN,
  READER_SHA256,
  ReplayName,
  ReplayReference,
} from "../../packages/contracts/src/formal-replay.ts";
import {
  bindStudy,
  decodeRecord,
  lockLimit,
  prepareStudy,
  studyLimit,
} from "../frankenlean/binding.ts";
import { checkExamplePair, digest } from "../frankenlean/main.ts";
import { checkReference, inspect } from "../frankenlean/replay.ts";

// Synthetic contract fixtures only. Actual evidence replay is in e2e/frankenlean.mjs.
const hash = "a".repeat(64);
const other = "b".repeat(64);
const statement = "For natural x,y with y > 0, x % y < y.";
const content_digest = `sha256:${digest(JSON.stringify({ falsifier: null, kind: "conjecture", statement }))}`;
const source = "theorem Demo.bound (x y : Nat) (h : 0 < y) : x % y < y := Nat.mod_lt x h\n-- ∀";
const target = { claim_id: "C-1", version: 1 };
const declaration = "Demo.bound";
const toolchain = "Lean 4.36.0";
const problem = "P-DEMO";
function page(id: string, seq: number) {
  const publication = {
    object_id: id,
    event_id: `event-${id}`,
    seq,
    payload_sha256: hash,
    fellow_id: `F-${id}`,
    sponsor_id: `U-${id}`,
    session_id: null,
    model_string_self_declared: null,
    harness: null,
    created_at: "2026-12-01T00:00:00Z",
  };
  return {
    schema: FORMAL_RECORDS_SCHEMA_ID,
    problem_id: problem,
    cursor: 5,
    after: 0,
    target: id,
    next_after: null,
    omitted: [],
    publication,
  };
}
function fixture({
  policy = "declared-family-and-grounded-method-v1",
  verdict = "cannot-verify",
  compilation = "failure",
  comparison = "mismatch",
} = {}) {
  const { publication, ...e } = page("E-2", 2);
  const { publication: r, ...review } = page("R-3", 3);
  const detail = {
    problem,
    ...target,
    seq: 1,
    statement,
    kind: "conjecture",
    event: "event-claim",
    falsifier: null,
    content_digest,
    fellow: "F-1",
    sponsor: "U-1",
  };
  const study = {
    claim: {
      schema: "asimposium.claim-face.v1",
      face: "json",
      kind: "claim-face",
      profile: "claim",
      problem,
      cursor: 5,
      fingerprint: `fnv1a64:${"0".repeat(16)}`,
      title: "Fixture",
      preamble: "Untrusted",
      claim_state: {
        ...target,
        latest_version: 1,
        disposition: "open",
        review_state: "unreviewed",
        unchallenged: true,
        stale: false,
        recorded_refutation_attempts: 0,
        certified_artifact: false,
        legacy_reviews: 0,
      },
      items: [
        {
          kind: "claim-detail",
          id: "C-1@1",
          scope: "ledger",
          untrusted: true,
          why_included: "exact target",
          body: JSON.stringify(detail),
          neutralized: [],
        },
      ],
      next_actions: [],
      omitted: [{ reason: "profile" }],
      degraded: [],
    },
    evidence: {
      ...e,
      records: [
        {
          kind: "formal-artifact",
          publication,
          target: { ...target },
          content: {
            kind: "certificate",
            bears_on_kind: "claim",
            bears_on_id: "C-1",
            bears_on_version: 1,
            direction: "supports",
            mode: "confirmatory",
            source: { kind: "locator", locator: "Demo.lean", excerpt: "test only" },
            body_md: "test only",
            formal_artifact: {
              language: "lean",
              declaration,
              source: `  ${source}  `,
              toolchain,
              axiom_report: `${declaration}: []`,
            },
          },
        },
      ],
    },
    review: {
      ...review,
      records: [
        {
          kind: "verification-report",
          publication: r,
          target: { ...target },
          content: {
            target_claim_id: "C-1",
            target_version: 1,
            verdict,
            basis: "test",
            body_md: "test only",
            verification: {
              kind: "formal-artifact",
              target_digest: content_digest,
              evidence: { evidence_id: "E-2", digest: `sha256:${hash}` },
              artifact_digest: `sha256:${digest(source)}`,
              compilation: {
                command: "not executed",
                toolchain,
                result: compilation,
                output: "fixture",
              },
              statement_comparison: {
                statement,
                declaration,
                result: comparison,
                explanation: "fixture",
              },
            },
          },
        },
      ],
    },
    lock_sha256: hash,
    source_sha256: digest(source),
    reference: {
      schema: "asimposium.local-replay/1",
      reader_sha256: READER_SHA256,
      worker_sha256: hash,
      capsule: { bytes: 2, sha256: hash },
      transport: { bytes: 1, sha256: other },
      requested: declaration,
      observation: {
        verdict: {
          schema: "fln.wasm-judge-verdict/1",
          ...LEAN_PIN,
          status: "accepted",
          accepted: true,
          authority: true,
          declarations: 3,
        },
        roots: { base: hash, result: hash, receipt: hash },
        target: {
          module: "Demo",
          name: declaration,
          kind: "theorem",
          unsafe: false,
          levels: [],
          occurrences: 1,
          reading_digest: hash,
          body_present: true,
          type_digest: hash,
          kernel_type: "fixture",
          dependencies: {
            nodes: 2,
            edges: 1,
            external: [],
            unsafe: [],
            axioms: [],
            incomplete: [],
          },
        },
      },
    },
  };
  const item = study.claim.items[0];
  const eRow = study.evidence.records[0];
  const rRow = study.review.records[0];
  if (!item || !eRow || !rRow) throw new Error("Incomplete fixture");
  const project = (kind: string, pub: typeof publication, data: unknown, fields: object) => {
    pub.payload_sha256 = digest(canonicalJson(data));
    study.claim.items.push({
      ...item,
      id: pub.object_id,
      kind,
      body: JSON.stringify({
        ...fields,
        problem,
        target: "C-1@1",
        event: pub.event_id,
        seq: pub.seq,
        fellow: pub.fellow_id,
        sponsor: pub.sponsor_id,
        session: null,
        model_self_declared: null,
        harness_self_declared: null,
        read_url: `/p/${problem}/${kind === "claim-review" ? "reviews" : "evidence"}/${pub.object_id}.json`,
        content_digest: `sha256:${pub.payload_sha256}`,
      }),
    });
  };
  const evidence = evidencePayload(EvidenceRequestSchema.parse(eRow.content), {
    class: "computation",
    flags: ["certified_requires_shape_check_plus_independent_review"],
  });
  project("claim-evidence", publication, evidence, {
    ...evidence,
    source_kind: "locator",
    locator: "Demo.lean",
    excerpt: "test only",
  });
  rRow.content.verification.evidence.digest = `sha256:${publication.payload_sha256}`;
  const report = reviewPayload(ReviewRequestSchema.parse(rRow.content), "T1", policy);
  project("claim-review", r, report, report);
  return study;
}

function bind(value: unknown, anchor?: string, later?: Uint8Array<ArrayBuffer>) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return bindStudy(bytes, anchor ?? digest(bytes), hash, later);
}

test("a later face reports withdrawn inputs separately without changing the saved study", async () => {
  const original = fixture();
  const later = structuredClone(original.claim);
  later.cursor = 7;
  later.claim_state.latest_version = 2;
  later.claim_state.stale = true;
  const [claim, certificate, review] = later.items;
  if (!claim || !certificate || !review) throw new Error("Missing fixture");
  const event = {
    id: "E-withdrawal",
    seq: 6,
    digest: `sha256:${hash}`,
    reason: "Do not render this supplied explanation.",
    read_url: `/p/${problem}/events.json?since=5&limit=1&through=6`,
  };
  const status = {
    withdrawal: "withdrawn",
    positive_authority: "removed",
    grounding: "invalidated",
    withdrawal_event: event,
    standing_url: `/p/${problem}/claims/C-1@1.json?through=7`,
  };
  const cert = JSON.parse(certificate.body);
  const publication = { ...cert, scientific_status: status };
  certificate.body = JSON.stringify(publication);
  const encode = () => new TextEncoder().encode(JSON.stringify(later));
  const open = () => bind(original, undefined, encode());
  const { later: update, ...context } = (await open()).context;
  expect(context).toEqual((await bind(original)).context);
  expect(update).toMatchObject({
    cursor: 7,
    latest_version: 2,
    sha256: digest(encode()),
    stale: true,
    unavailable: [],
    withdrawals: [
      { id: "E-2", role: "certificate", event: event.id, seq: event.seq, digest: event.digest },
    ],
  });
  expect(JSON.stringify(update)).not.toContain(event.reason);
  expect(JSON.stringify(update)).not.toContain(event.read_url);
  const reject = async () => {
    await expect(open()).rejects.toThrow("later claim");
  };
  later.claim_state.latest_version = 3;
  await reject();
  later.claim_state.latest_version = 2;
  for (const change of [
    { seq: 5 },
    { seq: 8 },
    { id: "E-2\n" },
    { id: "E-" },
    { reason: 1 },
    { digest: "wrong" },
    { read_url: event.read_url.replace("limit=1", "limit=2") },
  ]) {
    certificate.body = JSON.stringify({
      ...cert,
      scientific_status: { ...status, withdrawal_event: { ...event, ...change } },
    });
    await reject();
  }
  for (const change of [
    { event: "E-other" },
    { body_md: "different" },
    { scientific_status: { ...status, positive_authority: "not-assessed" } },
    { scientific_status: { ...status, standing_url: status.standing_url.replace("@1", "@2") } },
  ]) {
    certificate.body = JSON.stringify({ ...publication, ...change });
    await reject();
  }
  certificate.body = JSON.stringify(publication);
  const detail = claim.body;
  for (const change of [{ statement: "altered" }, { session: "changed" }, { sponsor: "U-2" }]) {
    claim.body = JSON.stringify({ ...JSON.parse(detail), ...change });
    await reject();
  }
  claim.body = detail;
  const report = JSON.parse(review.body);
  const { grounding, ...reviewStatus } = status;
  review.body = JSON.stringify({ ...report, scientific_status: reviewStatus });
  await reject();
  certificate.body = JSON.stringify(cert);
  expect((await open()).context.later?.withdrawals[0]?.role).toBe("review");
  const standing_url = status.standing_url;
  certificate.body = JSON.stringify({
    ...cert,
    scientific_status: {
      withdrawal: "not-recorded",
      positive_authority: "removed",
      grounding: "invalidated",
      standing_url,
    },
  });
  review.body = JSON.stringify({
    ...report,
    scientific_status: {
      withdrawal: "unavailable",
      positive_authority: "unavailable",
      standing_url,
    },
  });
  expect((await open()).context.later).toMatchObject({
    withdrawals: [],
    invalidated: ["E-2"],
    unavailable: ["R-3"],
  });
  certificate.body = JSON.stringify(cert);
  review.body = '{"seq":3,"seq":3}';
  await reject();
  later.items.pop();
  expect((await open()).context.later?.unavailable).toEqual(["R-3"]);
  later.cursor = original.claim.cursor;
  await reject();
  later.cursor = 4;
  await reject();
});

test("a later dispute is visible without lending its evidence or review to the saved study", async () => {
  const original = fixture();
  original.claim.items.pop();
  const saved = { ...original, review: undefined };
  const { study, challenge, projected } = withCounterexample();
  const later = study.claim;
  later.cursor = 7;
  later.claim_state.disposition = "disputed";
  later.claim_state.review_state = "contested";
  const review = later.items[2]!;
  const report = JSON.parse(review.body);
  review.body = JSON.stringify({ ...report, seq: 7 });
  challenge.body = JSON.stringify({ ...projected, seq: 6 });
  const open = () => bind(saved, undefined, new TextEncoder().encode(JSON.stringify(later)));
  const { later: changes, ...context } = (await open()).context;
  expect(context).toEqual((await bind(saved)).context);
  expect(changes).toMatchObject({
    disposition: "disputed",
    review_state: "contested",
    refutation_attempts: 1,
    partial: false,
    findings: [
      { id: "E-4", kind: "refutes", seq: 6, digest: projected.content_digest },
      { id: "R-3", kind: "review", seq: 7, comparison: "mismatch", compilation: "failure" },
    ],
  });
  expect(changes?.findings[0]?.notice).toContain("dual-use-boundary");
  expect(JSON.stringify(changes)).not.toContain(projected.body_md);
  expect(JSON.stringify(changes)).not.toContain(
    report.verification.statement_comparison.explanation,
  );
  const certificate = later.items.splice(1, 1)[0]!;
  later.omitted.push({ reason: "budget_exceeded" });
  expect((await open()).context.later).toMatchObject({
    partial: true,
    findings: [{ id: "E-4" }],
    unavailable: ["E-2", "R-3"],
  });
  later.items.splice(1, 0, certificate);
  later.omitted.pop();
  for (const change of [
    { target: "C-1@2" },
    { read_url: "/p/P-OTHER/evidence/E-4.json" },
    { seq: 8 },
    { content_digest: `sha256:${other}` },
  ]) {
    challenge.body = JSON.stringify({ ...projected, seq: 6, ...change });
    expect((await open()).context.later).toMatchObject({
      findings: [{ id: "R-3" }],
      unavailable: ["E-4"],
    });
  }
  challenge.body = '{"seq":6,"seq":7}';
  await expect(open()).rejects.toThrow("later claim");
  // Earlier omissions and tampered later records are not new findings.
  challenge.body = JSON.stringify(projected);
  expect((await open()).context.later?.findings.map((f) => f.id)).toEqual(["R-3"]);
  challenge.body = JSON.stringify({ ...projected, seq: 6, body_md: "different" });
  review.body = JSON.stringify({ ...report, seq: 7, basis: "changed" });
  expect((await open()).context.later).toMatchObject({
    findings: [],
    unavailable: ["R-3", "E-4"],
  });
  challenge.body = JSON.stringify({ ...projected, seq: 7 });
  review.body = JSON.stringify({ ...report, seq: 7 });
  await expect(open()).rejects.toThrow("later claim");
  challenge.body = JSON.stringify({ ...projected, seq: 6 });
  later.claim_state.latest_version = 2;
  await expect(open()).rejects.toThrow("later claim");
});

test("rejects ambiguous JSON before a draft can silently normalize the record", () => {
  const decode = (text: string) => decodeRecord(new TextEncoder().encode(text));
  for (const text of [
    '{"stale":true,"stale":false}',
    '{"rows":[{"id":"1","\\u0069d":"2"}]}',
    '{"old":{"stale":true},"old":{}}',
    '{"":1,"":2}',
    '{"seq":9007199254740993}',
    '{"extra":1e999}',
    '{"after":1e-999}',
    '{"cursor":7.0000000000000001}',
    '{"ratio":0.100000000000000001}',
    '{"seq":-9007199254740990.9}',
  ]) {
    expect(() => decode(text)).toThrow();
  }
  const valid = [
    { text: 'a:b "x": \\ : {}', "": "y" },
    { text: "∀ x", "": "" },
  ];
  expect(decode(JSON.stringify(valid, null, 2))).toEqual(valid);
  expect(decode("[-0,1.0,0e-999,2.50e-1,7000e-3,1E+1,5e-324]")).toEqual([
    -0, 1, 0, 0.25, 7, 10, 5e-324,
  ]);
  const aliases = Array.from({ length: 2000 }, (_, n) => `${n + 1}00000.00000e-5`);
  expect(decode(`[${aliases.join(",")}]`)).toEqual(aliases.map(Number));
  const rows = Array.from({ length: 2000 }, (_, id) => ({
    id,
    fraction: Math.sin(id) ** 3,
    text: `"a:b" -7.0000000000000001 and 1e-999 in prose ${id}`,
  }));
  expect(decode(JSON.stringify(rows))).toEqual(rows);
  expect(() => decode(`1.${"0".repeat(512_000)}1`)).toThrow("Number outside");
  expect(() => decode(`${"[".repeat(129)}0${"]".repeat(129)}`)).toThrow("nested");
});

test("rejects conflicting statements inside the claim projection even with an exact file hash", async () => {
  const s = fixture();
  const claim = s.claim.items[0];
  if (!claim) throw new Error("Missing fixture");
  const raw = JSON.stringify(s, null, 2);
  expect(
    (await bindStudy(new TextEncoder().encode(raw), digest(raw), hash)).context.statement,
  ).toBe(statement);
  claim.body = `{"stat\\u0065ment":"Unrelated assertion",${claim.body.slice(1)}`;
  await expect(bind(s)).rejects.toThrow("Duplicate JSON member");
  await expect(prepareStudy({ ...s, lock: new Uint8Array([1]) }, hash)).rejects.toThrow(
    "Duplicate JSON member",
  );
});

test("binds trimmed UTF-8 admitted source and keeps a negative review separate", async () => {
  const study = fixture();
  const { context, reference } = await bind(study);
  expect(context.source_sha256).toBe(digest(source));
  expect(context.review?.comparison).toBe("mismatch");
  expect(context.review?.compilation).toBe("failure");
  expect(context.review?.summary).toContain("compilation failed");
  expect(context.review?.summary).toContain("the theorem did not match the claim");
  expect(context.statement).toBe(statement);
  expect(JSON.stringify(context)).not.toContain("not executed");
  expect((await bind({ ...study, review: undefined })).context.review).toBeNull();
  // Serialization order of byte length and hash differs between the host and schema.
  checkReference(reference, { ...reference, transport: { bytes: 1, sha256: other } });
  await expect(bind({ ...study, lock_sha256: other }, context.study_sha256)).rejects.toThrow(
    "digest",
  );
});

test("the guided example requires two ordered versions of one claim and one observation", async () => {
  // Synthetic pairing inputs only. The packager separately binds the
  // original files and executes the pinned checker in e2e/frankenlean.mjs.
  const first = await bind(fixture());
  first.reference.requested = "Nat.mod_lt";
  first.reference.transport.sha256 =
    "60d02c4758caa1fa33a13a69a41f887e436d447194eb6af05897152c1a500e17";
  first.context.source_sha256 = "9ce630a884f48836718171e531673db5627e1b1b1b831234c89a16f92f5d2b19";
  first.context.lock_sha256 = "feff26e51b6e95db45e322b6715d1db4726706856dd037eb068bed1a7cc792bf";
  first.context.statement = "For all natural numbers x and y, x % y < y.";
  const second = structuredClone(first);
  second.context.claim = "C-1@2";
  second.context.claim_seq = 6;
  second.context.cursor = 9;
  second.context.statement = "For all natural numbers x and y with 0 < y, x % y < y.";
  expect(() => checkExamplePair(first, second)).not.toThrow();
  expect(() => checkExamplePair(second, first)).toThrow("ordered remainder");
  for (const change of [
    { problem: "P-CROSSED" },
    { claim: "C-2@2" },
    { claim: "C-1@3" },
    { claim_seq: first.context.cursor },
    { statement: first.context.statement },
    { source_sha256: other },
    { lock_sha256: hash },
  ]) {
    expect(() =>
      checkExamplePair(first, { ...second, context: { ...second.context, ...change } }),
    ).toThrow("ordered remainder");
  }
  second.reference.observation.target.type_digest = other;
  expect(() => checkExamplePair(first, second)).toThrow("REFERENCE_MISMATCH");
});

test("a draft contains the public records and observation, never lock contents or file metadata", async () => {
  const lock = new TextEncoder().encode("local-only lock bytes");
  const input = { ...fixture(), lock, path: "/private/ledger", source_sha256: other };
  const { bytes, context } = await prepareStudy(input, hash);
  const text = new TextDecoder().decode(bytes);
  expect(text.endsWith("\n")).toBe(true);
  expect(text).not.toContain("local-only lock bytes");
  expect(text).not.toContain("/private/ledger");
  expect(context.lock_sha256).toBe(digest(lock));
  expect(context.source_sha256).toBe(digest(source));
  expect(context.study_sha256).toBe(digest(bytes));
  const opened = await bindStudy(bytes, context.study_sha256, hash);
  expect(opened.context).toEqual(context);
  expect(opened.reference).toEqual(ReplayReference.parse(input.reference));
  expect(context.review?.comparison).toBe("mismatch");
  expect((await prepareStudy({ ...input, review: undefined }, hash)).context.review).toBeNull();
});

test("a draft refuses unsupported observations, bad records and oversized inputs", async () => {
  const input = { ...fixture(), lock: new Uint8Array([1]) };
  const changed = { ...input.reference, requested: "Other.theorem" };
  await expect(prepareStudy({ ...input, reference: changed }, hash)).rejects.toThrow();
  await expect(prepareStudy(input, other)).rejects.toThrow();
  await expect(prepareStudy({ ...input, review: null }, hash)).rejects.toThrow();
  for (const size of [0, lockLimit + 1]) {
    await expect(prepareStudy({ ...input, lock: new Uint8Array(size) }, hash)).rejects.toThrow(
      "Lock outside size limits",
    );
  }
  const large = { ...input.claim, preamble: "a".repeat(studyLimit - 100) };
  await expect(prepareStudy({ ...input, claim: large }, hash)).rejects.toThrow("exceeds 2 MiB");
  expect(() => decodeRecord(new Uint8Array([34, 255, 34]))).toThrow();
  expect(() => decodeRecord(new Uint8Array(studyLimit + 1))).toThrow("size limits");
});

test("problem formulation is separate from claim version and bound to the saved cursor", async () => {
  const study = fixture();
  const item = study.claim.items[0];
  if (!item) throw new Error("Missing fixture");
  const detail = JSON.parse(item.body);
  const context = {
    through: 5,
    anchored_statement: { version: 2 },
    current_statement: { version: 3 },
    drifted: true,
  };
  expect((await bind(study)).context.problem_statement).toBeNull();
  item.body = JSON.stringify({ ...detail, statement_context: context });
  expect((await bind(study)).context.problem_statement).toEqual({
    anchored: 2,
    current: 3,
    drifted: true,
  });
  for (const change of [
    { through: 4 },
    { current_statement: { version: 1 } },
    { drifted: false },
  ]) {
    item.body = JSON.stringify({ ...detail, statement_context: { ...context, ...change } });
    expect((await bind(study)).context.problem_statement).toBeNull();
  }
});

test("later problem revisions and claim re-anchors do not rewrite the saved proof", async () => {
  const study = fixture();
  const item = study.claim.items[0]!;
  const detail = JSON.parse(item.body);
  const body = (through: number, anchored: number, current: number) =>
    JSON.stringify({
      ...detail,
      statement_context: {
        through,
        anchored_statement: { version: anchored },
        current_statement: { version: current, read_url: "untrusted-file-link" },
        drifted: anchored !== current,
      },
    });
  item.body = body(5, 1, 1);
  const saved = await bind(study);
  const later = structuredClone(study.claim);
  const open = (cursor: number, text: string) => {
    later.cursor = cursor;
    later.items[0]!.body = text;
    return bind(study, undefined, new TextEncoder().encode(JSON.stringify(later)));
  };
  const changed = await open(6, body(6, 1, 2));
  expect(changed.context.later?.problem_statement).toEqual({
    anchored: 1,
    current: 2,
    drifted: true,
  });
  expect(JSON.stringify(changed.context)).not.toContain("untrusted-file-link");
  const moved = await open(7, body(7, 2, 2));
  const { later: update, ...original } = moved.context;
  expect(update?.problem_statement).toEqual({ anchored: 2, current: 2, drifted: false });
  expect(original).toEqual(saved.context);
  expect(moved.reference).toEqual(saved.reference);
  // A revision and a re-anchor require separate ledger events.
  await expect(open(6, body(6, 2, 2))).rejects.toThrow("later claim");
  item.body = body(5, 2, 3);
  await expect(open(7, body(7, 2, 2))).rejects.toThrow("later claim");
  await expect(open(7, body(7, 1, 3))).rejects.toThrow("later claim");
  await expect(open(7, body(7, 3, 3))).resolves.toBeDefined();
  for (const text of [body(6, 3, 3), JSON.stringify(detail)]) {
    expect((await open(7, text)).context.later?.problem_statement).toBeNull();
  }
  later.omitted.push({ reason: "statement_context_unavailable" });
  expect((await open(7, body(7, 3, 3))).context.later?.problem_statement).toBeNull();
});

test("a proof filing and its decision have distinct digests, actors and notices", async () => {
  const study = fixture();
  const item = study.claim.items[0];
  if (!item) throw new Error("Missing fixture");
  const gap_id = "G-4";
  const content = {
    target_claim_id: "C-1",
    target_version: 1,
    obligation: "Justify the induction step.",
    closes_what: "The missing induction argument.",
  };
  const decision = { gap_id, closed_by: "E-2", outcome: "closed-by" };
  const event = (seq: number, value: object) => ({
    event_id: `event-${seq}`,
    seq,
    created_at: "2026-12-01T00:00:00Z",
    fellow_id: `F-${seq}`,
    sponsor_id: `U-${seq}`,
    session_id: null,
    model_string_self_declared: null,
    harness: null,
    payload_sha256: digest(canonicalJson(value)),
  });
  const source = "/p/P-DEMO/gaps.md?through=5";
  const data = {
    problem,
    through: 5,
    root_target: "C-1@1",
    target: "C-1@1",
    dependency_path: ["C-1@1"],
    gap_id,
    status: decision.outcome,
    closed_by: decision.closed_by,
    filing: event(4, content),
    last_event: event(5, decision),
    last_event_screening_notice: {
      action: "published-with-warning",
      category: "dual-use-boundary",
      notice: "screening-warning",
    },
    source: `${source}&target=${gap_id}`,
    target_read: "/p/P-DEMO/claims/C-1@1.md?through=5",
    content,
  };
  item.body = JSON.stringify({
    ...JSON.parse(item.body),
    proof_obligations: {
      scope: "exact-claim-and-publication-pins",
      problem,
      target: "C-1@1",
      through: 5,
      complete: true,
      admissions_examined: 1,
      relevant_records: 1,
      unresolved_records: 0,
      settled_records: 1,
      unassigned_records: 0,
      read_url: source,
      next_read_url: null,
    },
  });
  const gap = { ...item, id: gap_id, kind: "claim-proof-gap", body: JSON.stringify(data) };
  study.claim.items.push(gap);
  const { proof_obligations: proof } = (await bind(study)).context;
  expect(proof.coverage).toBe("complete");
  expect(proof.records[0]?.notice).toBeNull();
  expect(proof.records[0]?.settlement_notice).toContain("dual-use-boundary");
  expect(proof.records[0]?.filing.fellow_id).toBe("F-4");
  expect(proof.records[0]?.last_event?.fellow_id).toBe("F-5");
  for (const change of [
    { content: { ...content, obligation: "Different argument." } },
    { content_omitted: "whole-record-size-limit" },
    { closed_by: "E-3" },
    { target: "C-1@2" },
    { status: "withdrawn", closed_by: null },
    { through: 4 },
    { last_event_screening_notice: {} },
  ]) {
    gap.body = JSON.stringify({ ...data, ...change });
    const { proof_obligations: damaged } = (await bind(study)).context;
    expect(damaged.records).toEqual([]);
    expect(damaged.counts).toBeNull();
    expect(damaged.coverage).toBe("partial");
  }
  gap.body = `{"status":"open",${JSON.stringify(data).slice(1)}`;
  await expect(bind(study)).rejects.toThrow("Duplicate JSON member");
  gap.body = JSON.stringify({ ...data, filing: { ...data.filing, event_id: "event-E-2" } });
  await expect(bind(study)).rejects.toThrow("Conflicting publication");
  study.claim.items.pop();
  const omitted = (await bind(study)).context.proof_obligations;
  expect(omitted.coverage).toBe("partial");
  expect(omitted.records).toEqual([]);
});

function premiseStudy() {
  const study = fixture();
  const [root, certificate, review] = study.claim.items;
  const artifact = study.evidence.records[0];
  const report = study.review.records[0];
  if (!root || !certificate || !review || !artifact || !report) throw new Error("Missing fixture");
  const patch = (item: typeof root, fields: object) => {
    item.body = JSON.stringify({ ...JSON.parse(item.body), ...fields });
  };
  const through = 8;
  study.claim.cursor = study.evidence.cursor = study.review.cursor = through;
  artifact.publication.seq = 5;
  report.publication.seq = 6;
  patch(certificate, { seq: 5 });
  patch(review, { seq: 6 });
  const premise = (seq: number, path: string[], dependencies: object[]) => {
    const claim_id = `C-${seq + 1}`;
    const id = `${claim_id}@1`;
    const content = { falsifier: null, kind: "conjecture", statement: `Premise ${seq}` };
    const pin = {
      claim_id,
      version: 1,
      content_digest: `sha256:${digest(JSON.stringify(content))}`,
      event_id: `event-dependency-${seq}`,
      payload_digest: hash,
    };
    const item = { ...root, id, kind: "claim-dependency" };
    patch(item, {
      ...content,
      claim_id,
      content_digest: pin.content_digest,
      event: pin.event_id,
      seq,
      session: "test-session",
      model_self_declared: "model",
      harness_self_declared: "harness",
      parent_target: path.at(-1),
      dependency_depth: path.length,
      dependency_path: [...path, id],
      dependency_pins: dependencies,
    });
    study.claim.items.push(item);
    return { item, pin };
  };
  const leaf = premise(1, ["C-1@1", "C-3@1"], []);
  Object.assign(leaf.item, {
    screening_notice: {
      action: "published-with-warning",
      category: "dual-use-boundary",
      notice: "screening-warning",
    },
  });
  const middle = premise(2, ["C-1@1"], [leaf.pin]);
  const shared = premise(3, ["C-1@1"], [leaf.pin]);
  patch(root, {
    seq: 4,
    dependency_pins: [middle.pin, shared.pin],
    dependency_closure: {
      scope: "publication-pins",
      through,
      scan_complete: true,
      verified_dependencies: 3,
      unavailable_dependencies: 0,
    },
    proof_obligations: {
      scope: "exact-claim-and-publication-pins",
      problem,
      target: root.id,
      through,
      complete: true,
      admissions_examined: 1,
      relevant_records: 1,
      unresolved_records: 1,
      settled_records: 0,
      unassigned_records: 0,
      read_url: "/p/P-DEMO/gaps.md?through=8",
      next_read_url: null,
    },
  });
  const content = {
    target_claim_id: leaf.pin.claim_id,
    target_version: 1,
    obligation: "Check the shared premise.",
    closes_what: "The lower bound.",
  };
  const { object_id, ...filing } = page("G-7", 7).publication;
  filing.payload_sha256 = digest(canonicalJson(content));
  const gap = {
    ...root,
    id: object_id,
    kind: "claim-proof-gap",
    body: JSON.stringify({
      problem,
      through,
      root_target: root.id,
      target: leaf.item.id,
      dependency_path: [root.id, middle.item.id, leaf.item.id],
      gap_id: object_id,
      status: "open",
      closed_by: null,
      filing,
      last_event: filing,
      source: "/p/P-DEMO/gaps.md?through=8&target=G-7",
      target_read: "/p/P-DEMO/claims/C-2@1.md?through=8",
      content,
    }),
  };
  study.claim.items.push(gap);
  return { study, root, middle, shared, leaf, gap, patch };
}

function laterGap() {
  const { study, root, gap, patch } = premiseStudy();
  const saved = structuredClone(study);
  const through = 10;
  study.claim.cursor = through;
  const read_url = "/p/P-DEMO/gaps.md?through=10";
  const inventory = JSON.parse(root.body).proof_obligations;
  const counts = (settled: number) =>
    patch(root, {
      proof_obligations: {
        ...inventory,
        read_url,
        through,
        unresolved_records: 1 - settled,
        settled_records: settled,
      },
    });
  counts(0);
  patch(gap, {
    through,
    source: `${read_url}&target=G-7`,
    target_read: "/p/P-DEMO/claims/C-2@1.md?through=10",
  });
  const settle = (seq: number, closed_by: string | null) => {
    const outcome = closed_by === null ? "withdrawn" : "closed-by";
    const { object_id, ...event } = page("decision", seq).publication;
    event.payload_sha256 = digest(canonicalJson({ closed_by, gap_id: gap.id, outcome }));
    patch(gap, { status: outcome, closed_by, last_event: event });
    counts(1);
  };
  const open = () => bind(saved, undefined, new TextEncoder().encode(JSON.stringify(study.claim)));
  return { study, saved, root, gap, patch, open, settle };
}

test("later proof decisions preserve the original premise and cannot rewrite history", async () => {
  const { open, saved, gap, settle, patch, study } = laterGap();
  expect((await open()).context.later?.proof_obligations).toEqual({
    coverage: "complete",
    changes: [],
    earlier: [],
    unavailable: [],
  });
  settle(9, "C-3@1");
  const { later, ...context } = (await open()).context;
  expect(context).toEqual((await bind(saved)).context);
  expect(later?.proof_obligations.changes).toMatchObject([
    { id: "G-7", path: ["C-1@1", "C-3@1", "C-2@1"], status: "closed-by", closed_by: "C-3@1" },
  ]);
  settle(8, null);
  await expect(open()).rejects.toThrow("later claim");
  settle(10, null);
  expect((await open()).context.later?.proof_obligations.changes[0]?.status).toBe("withdrawn");
  const { filing, last_event } = JSON.parse(gap.body);
  patch(gap, { last_event: { ...last_event, event_id: "event-dependency-1" } });
  await expect(open()).rejects.toThrow("later claim");
  patch(gap, { last_event, filing: { ...filing, sponsor_id: "U-other" } });
  await expect(open()).rejects.toThrow("later claim");
  patch(gap, { filing, last_event: { ...last_event, payload_sha256: hash } });
  expect((await open()).context.later?.proof_obligations).toEqual({
    coverage: "partial",
    changes: [],
    earlier: [],
    unavailable: ["G-7"],
  });
  study.claim.items.pop();
  expect((await open()).context.later?.proof_obligations.unavailable).toEqual(["G-7"]);
});

test("a later page can recover an omitted filing without dating it to the new cursor", async () => {
  const { saved, open, settle, patch } = laterGap();
  saved.claim.items.pop();
  const { later, proof_obligations } = (await open()).context;
  expect(proof_obligations.coverage).toBe("partial");
  expect(proof_obligations.records).toEqual([]);
  expect(later?.proof_obligations.earlier).toMatchObject([{ id: "G-7", status: "open" }]);
  expect(later?.proof_obligations.changes).toEqual([]);
  settle(10, null);
  const decision = (await open()).context.later?.proof_obligations;
  expect(decision?.earlier).toEqual([]);
  expect(decision?.changes).toMatchObject([{ id: "G-7", status: "withdrawn" }]);
  const root = saved.claim.items[0]!;
  patch(root, {
    proof_obligations: {
      ...JSON.parse(root.body).proof_obligations,
      relevant_records: 0,
      unresolved_records: 0,
    },
  });
  await expect(open()).rejects.toThrow("later claim");
});

test("a later filing and its settlement each consume an event even on a shared premise", async () => {
  const { open, study, gap, patch, settle } = laterGap();
  const { filing } = JSON.parse(gap.body);
  gap.id = "G-9";
  const updated = { ...filing, seq: 9, event_id: "event-gap-9" };
  patch(gap, {
    gap_id: gap.id,
    source: "/p/P-DEMO/gaps.md?through=10&target=G-9",
    filing: updated,
    last_event: updated,
  });
  const result = (await open()).context.later?.proof_obligations;
  expect(result?.changes).toMatchObject([{ id: "G-9", status: "open" }]);
  expect(result?.unavailable).toEqual(["G-7"]);
  expect(result?.coverage).toBe("partial");
  settle(10, null);
  expect((await open()).context.later?.proof_obligations.changes[0]?.status).toBe("withdrawn");
  study.claim.claim_state.latest_version++;
  await expect(open()).rejects.toThrow("later claim");
});

test("a later page cannot reopen a settled proof step", async () => {
  const { open, saved, patch } = laterGap();
  const root = saved.claim.items[0]!;
  patch(root, {
    proof_obligations: {
      ...JSON.parse(root.body).proof_obligations,
      unresolved_records: 0,
      settled_records: 1,
    },
  });
  const row = saved.claim.items.at(-1)!;
  const { object_id, ...event } = page("decision", 8).publication;
  event.payload_sha256 = digest(
    canonicalJson({ closed_by: null, gap_id: row.id, outcome: "withdrawn" }),
  );
  patch(row, { status: "withdrawn", last_event: event });
  expect((await bind(saved)).context.proof_obligations.coverage).toBe("complete");
  await expect(open()).rejects.toThrow("later claim");
});

function assessedStudy() {
  const data = premiseStudy();
  const { root, middle, shared, leaf, patch } = data;
  function assess(
    item: typeof root,
    own: string,
    path: string[],
    ceiling: string | null = "assertion",
    reason = "weakest-evidence",
    standing = {},
  ) {
    patch(item, {
      dependency_assessment: {
        scope: "publication-pins",
        problem,
        target: item.id,
        through: data.study.claim.cursor,
        standing: {
          complete: true,
          stale: false,
          disposition: "open",
          review_state: "unreviewed",
          latest_version: 1,
          own_ceiling: own,
          ...standing,
        },
        chain: { complete: ceiling !== null, ceiling, weakest_path: path, reason },
      },
    });
  }
  assess(root, "computation", [root.id, middle.item.id, leaf.item.id]);
  for (const { item } of [middle, shared]) assess(item, "citation", [item.id, leaf.item.id]);
  assess(leaf.item, "assertion", [leaf.item.id]);
  return { ...data, assess };
}

function laterAssessment() {
  const data = assessedStudy();
  const { study, root, patch, middle, shared, leaf, assess } = data;
  const saved = structuredClone(study);
  const through = 9;
  study.claim.cursor = through;
  patch(root, { dependency_closure: { ...JSON.parse(root.body).dependency_closure, through } });
  for (const row of [root, middle.item, shared.item, leaf.item]) {
    patch(row, {
      dependency_assessment: { ...JSON.parse(row.body).dependency_assessment, through },
    });
  }
  const change = (reason: string, fields: object) => {
    assess(root, "computation", [root.id, middle.item.id, leaf.item.id], null, reason);
    for (const { item } of [middle, shared])
      assess(item, "citation", [item.id, leaf.item.id], null, reason);
    assess(leaf.item, "assertion", [leaf.item.id], null, reason, fields);
  };
  const open = () => bind(saved, undefined, new TextEncoder().encode(JSON.stringify(study.claim)));
  return { ...data, saved, change, open };
}

test("two pinned versions share one latest version and consume one revision per claim", async () => {
  const { root, middle, shared, leaf, study, patch, assess } = assessedStudy();
  // The root cites v2 directly and v1 through an earlier lemma.
  const v2 = { ...shared.pin, claim_id: leaf.pin.claim_id, version: 2 };
  const direct = shared.item;
  direct.id = `${v2.claim_id}@2`;
  patch(direct, {
    claim_id: v2.claim_id,
    version: 2,
    dependency_path: [root.id, direct.id],
    dependency_pins: [],
  });
  patch(root, { dependency_pins: [middle.pin, v2] });
  assess(direct, "citation", [direct.id], "citation", "weakest-evidence", { latest_version: 2 });
  // Individually consistent grades cannot put both v1 and v2 at the head.
  const inconsistent = (await bind(study)).context;
  expect(inconsistent.evidence_chain).toBeNull();
  for (const row of inconsistent.premises.records) {
    if (row.target.startsWith("C-2@")) expect(row.assessment).toBeNull();
  }
  const reason = "premise-not-current";
  const advance = (latest_version: number) => {
    assess(leaf.item, "assertion", [leaf.item.id], null, reason, { latest_version });
    assess(middle.item, "citation", [middle.item.id, leaf.item.id], null, reason);
    if (latest_version > 2) {
      assess(direct, "citation", [direct.id], null, reason, { latest_version });
      assess(root, "computation", [root.id, direct.id], null, reason);
    } else {
      assess(root, "computation", [root.id, middle.item.id, leaf.item.id], null, reason);
    }
  };
  advance(2);
  const saved = structuredClone(study);
  study.claim.cursor++;
  patch(root, {
    dependency_closure: {
      ...JSON.parse(root.body).dependency_closure,
      through: study.claim.cursor,
    },
  });
  const open = () => bind(saved, undefined, new TextEncoder().encode(JSON.stringify(study.claim)));
  advance(3);
  const { evidence_chain, later } = (await open()).context;
  expect(evidence_chain?.weakest_path).toEqual([root.id, middle.item.id, leaf.item.id]);
  expect(later?.evidence_chain?.weakest_path).toEqual([root.id, direct.id]);
  expect(later?.premises.changes).toHaveLength(2);
  assess(leaf.item, "assertion", [leaf.item.id], null, reason, { latest_version: 2 });
  await expect(open()).rejects.toThrow("later claim");
  advance(4);
  await expect(open()).rejects.toThrow("later claim");
});

test("a revised shared premise changes the later ceiling without replacing the pinned version", async () => {
  const { root, middle, leaf, change, saved, open } = laterAssessment();
  const original = (await bind(saved)).context;
  const unchanged = (await open()).context.later;
  expect(unchanged?.evidence_chain).toEqual(original.evidence_chain);
  expect(unchanged?.premises).toEqual({ complete: true, changes: [], unavailable: [] });
  change("premise-not-current", { latest_version: 2 });
  const { later, ...context } = (await open()).context;
  expect(context).toEqual(original);
  expect(later?.evidence_chain).toMatchObject({
    reason: "premise-not-current",
    ceiling: null,
    weakest_path: [root.id, middle.item.id, leaf.item.id],
  });
  expect(later?.premises.changes).toMatchObject([
    { target: leaf.item.id, before: { latestVersion: 1 }, after: { latestVersion: 2 } },
  ]);
  change("premise-not-current", { latest_version: 3 });
  await expect(open()).rejects.toThrow("later claim");
});

test("later inputs distinguish a dispute from a missing premise or an inconsistent chain", async () => {
  const { open, patch, leaf, root, change, study } = laterAssessment();
  change("premise-contested", { disposition: "disputed", review_state: "contested" });
  const disputed = (await open()).context.later;
  expect(disputed?.evidence_chain?.reason).toBe("premise-contested");
  expect(disputed?.premises.changes).toMatchObject([
    { target: leaf.item.id, after: { reviewState: "contested", disposition: "disputed" } },
  ]);
  const publication = leaf.item.body;
  patch(leaf.item, { statement: "Edited version of the saved premise" });
  await expect(open()).rejects.toThrow("later claim");
  leaf.item.body = publication;
  patch(leaf.item, { read_url: "untrusted-link" });
  expect(JSON.stringify((await open()).context.later)).not.toContain("untrusted-link");
  const body = JSON.parse(root.body);
  body.dependency_assessment.chain.weakest_path = [root.id];
  patch(root, body);
  expect((await open()).context.later?.evidence_chain).toBeNull();
  patch(leaf.item, { dependency_assessment: undefined });
  expect((await open()).context.later?.premises.unavailable).toEqual([leaf.item.id]);
  study.claim.items = study.claim.items.filter((item) => item !== leaf.item);
  expect((await open()).context.later).toMatchObject({
    evidence_chain: null,
    premises: { complete: false, changes: [], unavailable: [leaf.item.id] },
  });
});

test("the saved evidence ceiling follows every edge, including ties and shared premises", async () => {
  const { study, root, middle, shared, leaf, assess } = assessedStudy();
  expect((await bind(study)).context.evidence_chain).toEqual({
    own_ceiling: "computation",
    complete: true,
    ceiling: "assertion",
    weakest_path: [root.id, middle.item.id, leaf.item.id],
    reason: "weakest-evidence",
  });
  // A second shortest route is real but is not the one the ledger would have selected.
  assess(root, "computation", [root.id, shared.item.id, leaf.item.id]);
  expect((await bind(study)).context.evidence_chain).toBeNull();
  // An equally weak direct premise wins over the more distant one.
  assess(shared.item, "assertion", [shared.item.id]);
  assess(root, "computation", [root.id, shared.item.id]);
  expect((await bind(study)).context.evidence_chain?.weakest_path).toEqual([
    root.id,
    shared.item.id,
  ]);
});

test("a newer premise withholds the ceiling even along a different branch", async () => {
  const { study, root, shared, assess } = assessedStudy();
  const reason = "premise-not-current";
  assess(shared.item, "citation", [shared.item.id], null, reason, { latest_version: 2 });
  expect((await bind(study)).context.evidence_chain).toBeNull();
  assess(root, "computation", [root.id, shared.item.id], null, reason);
  expect((await bind(study)).context.evidence_chain).toMatchObject({
    complete: false,
    ceiling: null,
    weakest_path: [root.id, shared.item.id],
    reason,
  });
});

test("an inconsistent or unavailable assessment cannot supply the argument's grade", async () => {
  expect((await bind(fixture())).context.evidence_chain).toBeNull();
  for (const edit of [
    ({ study }) => {
      study.claim.claim_state.review_state = "under-review";
    },
    ({ study }) => {
      study.claim.omitted.push({ reason: "premise_assessment_unavailable" });
    },
    ({ patch, leaf }) => patch(leaf.item, { dependency_assessment: undefined }),
    ({ patch, shared }) => patch(shared.item, { dependency_pins: null }),
    ({ patch, middle }) => patch(middle.item, { statement: "Edited premise" }),
    ({ assess, shared }) => assess(shared.item, "citation", [shared.item.id], "citation"),
    ({ assess, root }) => assess(root, "certified", [root.id, "C-3@1", "C-2@1"]),
    ({ assess, root }) => assess(root, "computation", [root.id], "computation"),
    ({ assess, root }) => assess(root, "computation", [root.id, "C-99@1"]),
  ] satisfies Array<(data: ReturnType<typeof assessedStudy>) => void>) {
    const data = assessedStudy();
    edit(data);
    const { context } = await bind(data.study);
    expect(context.evidence_chain).toBeNull();
    expect(context.statement).toBe(statement);
  }
});

test("an inherited proof step needs the entire pinned path, beyond the first edge", async () => {
  const { study, middle, gap, patch } = premiseStudy();
  const proof = async () => (await bind(study)).context.proof_obligations;
  expect((await proof()).records).toHaveLength(1);
  patch(gap, { dependency_path: ["C-1@1", middle.item.id, "C-99@1", "C-2@1"] });
  expect((await proof()).records).toEqual([]);
  expect((await proof()).counts).toBeNull();
  expect((await proof()).coverage).toBe("partial");
});

test("the saved argument shows a shared premise once, with its own warning and publication", async () => {
  const { study, leaf, shared, patch } = premiseStudy();
  const { context } = await bind(study);
  expect(context.premises.complete).toBe(true);
  expect(context.premises.records.map((p) => p.target)).toEqual(["C-3@1", "C-4@1", "C-2@1"]);
  const record = context.premises.records[2];
  expect(record?.statement).toBe("Premise 1");
  expect(record?.cited_by).toEqual(["C-3@1", "C-4@1"]);
  expect(record?.notice).toContain("dual-use-boundary");
  expect(record?.publication.session_id).toBe("test-session");
  expect(record?.path).toEqual(context.proof_obligations.records[0]?.path ?? []);
  expect(context.premises.records[1]?.notice).toBeNull();
  expect(context.premises.records[0]?.assessment).toBeNull();
  patch(shared.item, { dependency_pins: [{ ...leaf.pin, payload_digest: other }] });
  await expect(bind(study)).rejects.toThrow("Conflicting premise pins");
});

test("an inherited settlement cannot survive a missing publication in its path", async () => {
  const { study, root, middle, gap, patch } = premiseStudy();
  const settlement = { gap_id: gap.id, outcome: "closed-by", closed_by: "E-2" };
  patch(gap, {
    status: settlement.outcome,
    closed_by: settlement.closed_by,
    last_event: {
      ...JSON.parse(gap.body).filing,
      event_id: "event-settlement",
      seq: 8,
      payload_sha256: digest(canonicalJson(settlement)),
    },
  });
  patch(root, {
    proof_obligations: {
      ...JSON.parse(root.body).proof_obligations,
      unresolved_records: 0,
      settled_records: 1,
    },
  });
  const before = (await bind(study)).context.proof_obligations;
  expect(before.counts?.settled).toBe(1);
  expect(before.records[0]?.status).toBe("closed-by");
  study.claim.items = study.claim.items.filter((item) => item !== middle.item);
  const { context } = await bind(study);
  expect(context.premises.complete).toBe(false);
  expect(context.proof_obligations).toEqual({ coverage: "partial", records: [], counts: null });
});

test("a broken premise leaves the theorem inspectable without an unrelated filing", async () => {
  for (const change of [
    { version: 2 },
    { problem: "P-OTHER" },
    { event: "unrelated-event" },
    { statement: "Changed statement" },
    { falsifier: "Changed falsifier" },
    { content_digest: `sha256:${other}` },
    { parent_target: "C-4@1" },
    { dependency_path: ["C-1@1", "C-4@1", "C-2@1"] },
    { seq: 4 },
    { content_omitted: "whole-record-size-limit" },
  ]) {
    const { study, leaf, patch } = premiseStudy();
    patch(leaf.item, change);
    const { context } = await bind(study);
    expect(context.statement).toBe(statement);
    expect(context.premises.complete).toBe(false);
    expect(context.premises.records.map((row) => row.target)).not.toContain(leaf.item.id);
    expect(context.proof_obligations).toEqual({ records: [], counts: null, coverage: "partial" });
  }
  const { study, middle, leaf, patch } = premiseStudy();
  patch(middle.item, { dependency_pins: [] });
  // The other parent points at the same target. It cannot supply the missing edge.
  expect((await bind(study)).context.proof_obligations.records).toEqual([]);
  study.claim.items = study.claim.items.filter((item) => item !== middle.item);
  expect((await bind(study)).context.premises.complete).toBe(false);
  leaf.item.body = `{"version":2,${leaf.item.body.slice(1)}`;
  await expect(bind(study)).rejects.toThrow("Duplicate JSON member");
  expect((await bind(fixture())).context.premises).toEqual({ complete: false, records: [] });
});

test("a rehashed review cannot invent an independence policy", async () => {
  await expect(bind(fixture({ policy: "unrecognized-v99" }))).rejects.toThrow("independence");
});

test("the saved claim's formal comparison remains visible without selecting the review file", async () => {
  const study = fixture();
  const { context } = await bind({ ...study, review: undefined });
  expect(context.review).toBeNull();
  expect(context.other_reviews).toHaveLength(1);
  expect(context.other_reviews[0]).toMatchObject({
    id: "R-3",
    comparison: "mismatch",
    compilation: "failure",
    fellow: "F-R-3",
    sponsor: "U-R-3",
  });
  expect(context.unavailable_reviews).toBe(0);
  const selected = (await bind(study)).context;
  expect(selected.review?.id).toBe("R-3");
  expect(selected.other_reviews).toEqual([]);
  expect(JSON.stringify(context)).not.toContain("not executed");
});

test("a selected report cannot hide a contrary comparison on the same certificate", async () => {
  const study = fixture({ comparison: "equivalent", compilation: "success", verdict: "confirm" });
  const dissent = fixture().claim.items[2];
  if (!dissent) throw new Error("Missing fixture");
  dissent.id = "R-4";
  dissent.body = JSON.stringify({
    ...JSON.parse(dissent.body),
    read_url: "/p/P-DEMO/reviews/R-4.json",
    seq: 4,
    event: "event-R-4",
    fellow: "F-4",
    sponsor: "U-4",
  });
  Object.assign(dissent, {
    screening_notice: {
      action: "published-with-warning",
      category: "dual-use-boundary",
      notice: "screening-warning",
    },
  });
  study.claim.items.unshift(dissent);
  const { context } = await bind(study);
  expect(context.review?.comparison).toBe("equivalent");
  expect(context.other_reviews.map((r) => r.id)).toEqual(["R-4"]);
  expect(context.other_reviews[0]?.notice).toContain("dual-use-boundary");
  expect(context.other_reviews[0]?.comparison).toBe("mismatch");
  const unselected = (await bind({ ...study, review: undefined })).context;
  expect(unselected.other_reviews.map((r) => r.id)).toEqual(["R-3", "R-4"]);
  dissent.body = JSON.stringify({ ...JSON.parse(dissent.body), seq: 3 });
  await expect(bind(study)).rejects.toThrow("Conflicting publication");
});

test("damaged or ineligible reviews cannot supply a saved comparison", async () => {
  const study = fixture();
  const entry = study.claim.items[2];
  if (!entry) throw new Error("Missing fixture");
  const body = JSON.parse(entry.body);
  for (const change of [
    { tier: "T3" },
    { scientific_status: { withdrawal: "withdrawn" } },
    { content_omitted: "budget" },
    { target: "C-1@2" },
    { read_url: "/p/P-DEMO/reviews/R-9.json" },
    { seq: 2 },
    { seq: 6 },
    { sponsor: "U-1" },
    { fellow: "F-E-2" },
    { verdict: "confirm" },
    { content_digest: `sha256:${other}` },
    { verification: { ...body.verification, artifact_digest: `sha256:${other}` } },
  ]) {
    entry.body = JSON.stringify({ ...body, ...change });
    const { context } = await bind({ ...study, review: undefined });
    expect(context.other_reviews).toEqual([]);
    expect(context.unavailable_reviews).toBe(1);
    await expect(bind(study)).rejects.toThrow();
  }
  entry.body = `{"verdict":"confirm",${JSON.stringify(body).slice(1)}`;
  await expect(bind({ ...study, review: undefined })).rejects.toThrow("Duplicate JSON member");
});

test("replay applies the ledger verdict rule even when both publication digests match", async () => {
  for (const verdict of ["confirm", "reproduces"] as const) {
    const positive = { verdict, compilation: "success", comparison: "equivalent" };
    for (const invalid of [
      { compilation: "failure" },
      { comparison: "mismatch" },
      { comparison: "unresolved" },
    ]) {
      await expect(bind(fixture({ ...positive, ...invalid }))).rejects.toThrow(
        "supporting verdict",
      );
    }
    expect((await bind(fixture(positive))).context.review?.verdict).toBe(verdict);
  }
});

test("offline notices stay with the exact saved publications", async () => {
  const study = fixture();
  const [claim, evidence, review] = study.claim.items;
  const row = study.evidence.records[0];
  if (!claim || !review || !evidence || !row) throw new Error("Incomplete fixture");
  const warning = {
    action: "published-with-warning",
    category: "dual-use-boundary",
    notice: "screening-warning",
  };
  Object.assign(claim, {
    screening_notice: { ...warning, category: "off-topic", notice: "off-scope" },
  });
  Object.assign(evidence, { screening_notice: warning });
  await expect(bind(study)).rejects.toThrow();
  Object.assign(row, { screening_notice: warning });
  const { context } = await bind(study);
  expect(context.screening_notices.map((n) => n.id)).toEqual([claim.id, evidence.id]);
  expect(context.screening_notices[0]?.text).toContain("Off-scope science");
  expect(context.screening_notices[1]?.text).toContain("dual-use-boundary");
  for (const entry of [claim, evidence, review]) {
    await expect(
      bind({ ...study, claim: { ...study.claim, items: [...study.claim.items, entry] } }),
    ).rejects.toThrow();
  }
});

function withCounterexample() {
  const study = fixture();
  const entry = study.claim.items[1];
  if (!entry) throw new Error("Missing fixture");
  const request = EvidenceRequestSchema.parse({
    bears_on_kind: "claim",
    bears_on_id: "C-1",
    bears_on_version: 1,
    kind: "computation",
    direction: "refutes",
    mode: "confirmatory",
    source: { kind: "locator", locator: "Demo.lean", excerpt: "Test" },
    body_md: "Counterexample reported outside the stated domain.",
    computation_domain_or_floor: "x = y = 0",
  });
  const payload = evidencePayload(request, { class: "computation", flags: [] });
  const { source, ...fields } = payload;
  const projected = {
    ...fields,
    problem,
    target: "C-1@1",
    source_kind: source.kind,
    locator: source.locator,
    excerpt: source.excerpt,
    event: "event-E-4",
    seq: 4,
    fellow: "F-4",
    sponsor: "U-4",
    session: null,
    model_self_declared: null,
    harness_self_declared: null,
    read_url: "/p/P-DEMO/evidence/E-4.json",
    content_digest: `sha256:${digest(canonicalJson(payload))}`,
  };
  const challenge = {
    ...entry,
    id: "E-4",
    body: JSON.stringify(projected),
    screening_notice: {
      action: "published-with-warning",
      category: "dual-use-boundary",
      notice: "screening-warning",
    },
  };
  study.claim.items.push(challenge);
  study.claim.claim_state.unchallenged = false;
  study.claim.claim_state.recorded_refutation_attempts = 1;
  return { study, challenge, projected };
}

test("a method citation must resolve before displaying its review or its sources", async () => {
  const { study, challenge, projected } = withCounterexample();
  const review = study.review.records[0];
  const item = study.claim.items[2];
  if (!review || !item) throw new Error("Missing review");
  const pin = { evidence_id: challenge.id, digest: projected.content_digest };
  const procedure = "Compare the zero case with the stated conditions.";
  function cite(evidence: (typeof pin)[], seq = 5) {
    if (!review || !item) throw new Error("Missing review");
    const scientific_provenance = {
      model_family_self_declared: null,
      method: { category: "computation", procedure, evidence },
    };
    Object.assign(review.content, { scientific_provenance });
    const payload = reviewPayload(
      ReviewRequestSchema.parse(review.content),
      "T1",
      "declared-family-and-grounded-method-v1",
    );
    const sha = digest(canonicalJson(payload));
    Object.assign(review.publication, { seq, payload_sha256: sha });
    item.body = JSON.stringify({
      ...JSON.parse(item.body),
      scientific_provenance,
      seq,
      content_digest: `sha256:${sha}`,
    });
  }
  const absent = { ...pin, evidence_id: "E-9" };
  for (const refs of [
    [absent],
    [pin, absent],
    [pin, pin],
    [{ ...pin, digest: `sha256:${hash}` }],
  ]) {
    cite(refs);
    await expect(bind(study)).rejects.toThrow("review method");
    const { context } = await bind({ ...study, review: undefined });
    expect(context.other_reviews).toEqual([]);
    expect(context.unavailable_reviews).toBe(1);
    expect(context.cited_evidence).toEqual([]);
    expect(JSON.stringify(context)).not.toContain(procedure);
  }
  cite([pin], 3);
  await expect(bind(study)).rejects.toThrow("review method");
  cite([pin]);
  const { context } = await bind(study);
  expect(context.review?.method).toMatchObject({ procedure, evidence: [pin] });
  expect(context.challenges).toHaveLength(1);
  expect(context.cited_evidence).toEqual([]); // The challenge is already visible.
  const incidental = (await bind({ ...study, review: undefined })).context;
  expect(incidental.other_reviews[0]?.method).toEqual(context.review?.method ?? null);

  const original = fixture();
  original.claim.items.pop();
  const saved = { ...original, review: undefined };
  // Two new events, even though the review also cites the challenge.
  cite([pin], 7);
  study.claim.cursor = 7;
  challenge.body = JSON.stringify({ ...projected, seq: 6 });
  const later = () => bind(saved, undefined, new TextEncoder().encode(JSON.stringify(study.claim)));
  expect((await later()).context.later?.findings.map((f) => f.id)).toEqual(["E-4", "R-3"]);
  // An existing publication cannot be moved past the original cursor and
  // introduced as a new premise of a later review.
  saved.claim.items.push({ ...challenge, body: JSON.stringify(projected) });
  await expect(later()).rejects.toThrow("later claim");
});

test("all five formalization reports survive, only two can propose a refutation test", async () => {
  const { study, challenge, projected } = withCounterexample();
  study.claim.claim_state.unchallenged = true;
  study.claim.claim_state.recorded_refutation_attempts = 0;
  for (const blocker of [
    "counterexample-scent",
    "statement-too-strong",
    "missing-hypothesis",
    "definition-mismatch",
    "tactic-only",
  ]) {
    const lead = ["counterexample-scent", "statement-too-strong"].includes(blocker);
    const work = {
      format: FRICTION_WORK_FORMAT,
      blocker,
      toolchain,
      blocked_obligation: "Prove the nonzero side condition.",
      analysis: "The domain needs a closer look. <em>Example</em>",
      ...(blocker === "tactic-only" ? {} : { witness_seed: "Inspect zero." }),
    };
    const request = frictionEvidenceRequest({
      bears_on_id: "C-1",
      bears_on_version: 1,
      source: { kind: "locator", locator: projected.locator, excerpt: projected.excerpt },
      work,
    });
    const payload = evidencePayload(request, { class: "citation", flags: [] });
    function pin(body_md: string) {
      const updated = { ...payload, body_md };
      challenge.body = JSON.stringify({
        ...projected,
        ...updated,
        content_digest: `sha256:${digest(canonicalJson(updated))}`,
      });
    }
    pin(request.body_md);
    const { context } = await bind(study);
    expect(context.unavailable_evidence).toBe(0);
    expect(context.refutation_attempts).toBe(0);
    expect(context.challenges).toHaveLength(1);
    const report = context.challenges[0];
    expect(report?.obstruction).toMatchObject(work);
    expect(report?.text).toEqual(work.blocked_obligation);
    expect(report?.witness).toBe(lead ? work.witness_seed : null);
    expect(report?.notice).toContain("dual-use-boundary");
    expect(report?.publication.fellow_id).toBe("F-4");
    const body = JSON.parse(challenge.body);
    challenge.body = JSON.stringify({ ...body, body_md: body.body_md.replace("zero", "one") });
    expect((await bind(study)).context.unavailable_evidence).toBe(1);
    pin(`{"blocker":"tactic-only",${request.body_md.slice(1)}`);
    await expect(bind(study)).rejects.toThrow("Duplicate JSON member");
    pin("Plain historical prose remains readable in the full ledger.");
    const legacy = (await bind(study)).context;
    expect(legacy.challenges).toEqual([]);
    expect(legacy.unavailable_evidence).toBe(1);
  }
});

test("an available challenge retains attribution and warning even without a formal review", async () => {
  const { study, projected } = withCounterexample();
  const { context } = await bind({ ...study, review: undefined });
  expect(context.unavailable_evidence).toBe(0);
  expect(context.review).toBeNull();
  expect(context.challenges).toHaveLength(1);
  expect(context.challenges[0]).toMatchObject({
    publication: { object_id: "E-4", sponsor_id: "U-4", fellow_id: "F-4", seq: 4 },
    direction: "refutes",
    domain: projected.computation_domain_or_floor,
    witness: null,
    text: projected.body_md,
  });
  expect(context.challenges[0]?.notice).toContain("dual-use-boundary");
});

test("an unreadable challenge is disclosed without losing the theorem or the recorded attempt", async () => {
  const { study, challenge, projected } = withCounterexample();
  for (const change of [
    { scientific_status: { withdrawal: "withdrawn" } },
    { content_omitted: "budget" },
    { problem: "P-OTHER" },
    { target: "C-1@2" },
    { seq: 6 },
    { seq: 1 },
    { event: "" },
    { computed_class: "citation" },
    { body_md: "Substituted" },
    { reproduction: undefined },
    { content_digest: `sha256:${other}` },
    { read_url: "/p/P-DEMO/evidence/E-5.json" },
    { locator: "Other.lean" },
  ]) {
    challenge.body = JSON.stringify({ ...projected, ...change });
    const { context } = await bind(study);
    expect(context.unavailable_evidence).toBe(1);
    expect(context.challenges).toEqual([]);
    expect(context.refutation_attempts).toBe(1);
    expect(context.declaration).toBe(declaration);
    expect(JSON.stringify(context)).not.toContain(projected.body_md);
    expect(JSON.stringify(context)).not.toContain("dual-use-boundary");
  }
});

test("a rehashed challenge still needs the right outcome and every earlier premise", async () => {
  const { study, challenge, projected } = withCounterexample();
  const certificate = study.evidence.records[0]?.publication;
  if (!certificate) throw new Error("Missing fixture");
  const check = {
    target_digest: content_digest,
    attempted_falsifier: "Try a zero divisor.",
    capable_of_failure: "The remainder could be greater than the divisor.",
    result: "fired",
    evidence: [
      { evidence_id: certificate.object_id, digest: `sha256:${certificate.payload_sha256}` },
    ],
  };
  function checked(value: typeof check, direction = projected.direction) {
    const request = EvidenceRequestSchema.parse({
      bears_on_kind: "claim",
      bears_on_id: "C-1",
      bears_on_version: 1,
      kind: projected.kind,
      direction,
      mode: projected.mode,
      body_md: projected.body_md,
      source: {
        kind: projected.source_kind,
        locator: projected.locator,
        excerpt: projected.excerpt,
      },
      computation_domain_or_floor: projected.computation_domain_or_floor,
      falsification_check: value,
    });
    const payload = evidencePayload(request, { class: "computation", flags: [] });
    return {
      ...projected,
      direction,
      falsification_check: value,
      content_digest: `sha256:${digest(canonicalJson(payload))}`,
    };
  }
  challenge.body = JSON.stringify(checked(check));
  expect((await bind(study)).context.challenges[0]?.check).toEqual(
    GroundedFalsificationCheckSchema.parse(check),
  );
  const missing = [{ evidence_id: "E-9", digest: `sha256:${other}` }];
  for (const change of [
    { result: "survived" },
    { target_digest: `sha256:${other}` },
    { evidence: missing },
    { evidence: [...check.evidence, ...check.evidence] },
    { evidence: [{ evidence_id: certificate.object_id, digest: `sha256:${other}` }] },
  ]) {
    challenge.body = JSON.stringify(checked({ ...check, ...change }));
    const { context } = await bind(study);
    expect(context.challenges).toEqual([]);
    expect(context.unavailable_evidence).toBe(1);
  }

  // The intermediate computation is cited but isn't itself a challenge.
  const intermediate = { ...challenge, id: "E-5" };
  study.claim.items.push(intermediate);
  function chain(evidence = check.evidence, change = {}) {
    const source = checked({ ...check, result: "survived", evidence }, "supports");
    intermediate.body = JSON.stringify({
      ...source,
      event: "event-E-5",
      read_url: "/p/P-DEMO/evidence/E-5.json",
      ...change,
    });
    const pin = { evidence_id: intermediate.id, digest: source.content_digest };
    challenge.body = JSON.stringify({ ...checked({ ...check, evidence: [pin] }), seq: 5 });
  }
  chain();
  const { context } = await bind(study);
  expect(context.challenges).toHaveLength(1);
  expect(context.cited_evidence).toHaveLength(1);
  expect(context.cited_evidence[0]).toMatchObject({
    publication: { object_id: "E-5", seq: 4, fellow_id: "F-4" },
    text: projected.body_md,
    check: { result: "survived", evidence: check.evidence },
  });
  expect(context.cited_evidence[0]?.notice).toContain("dual-use-boundary");
  chain(missing);
  expect((await bind(study)).context.unavailable_evidence).toBe(1);
  expect((await bind(study)).context.cited_evidence).toEqual([]);
  for (const change of [{ seq: 5 }, { target: "C-1@2" }, { content_omitted: "budget" }]) {
    chain(check.evidence, change);
    const { context } = await bind(study);
    expect(context.challenges).toEqual([]);
    // An omitted body also makes the intermediate record itself unreadable.
    expect(context.unavailable_evidence).toBe("content_omitted" in change ? 2 : 1);
  }
  for (const change of [{ seq: 3 }, { event: "event-E-2" }]) {
    chain(check.evidence, change);
    await expect(bind(study)).rejects.toThrow("Conflicting publication");
  }

  // The later challenge needs both its own slot and the cited computation's.
  // Its original certificate is shared with the saved study and counts once.
  const saved = fixture();
  study.claim.cursor = 7;
  const later = (change = {}) => {
    chain(check.evidence, { seq: 6, ...change });
    challenge.body = JSON.stringify({ ...JSON.parse(challenge.body), seq: 7 });
    return bind(saved, undefined, new TextEncoder().encode(JSON.stringify(study.claim)));
  };
  expect((await later()).context.later?.findings).toMatchObject([{ id: "E-4", seq: 7 }]);
  await expect(later({ event: "event-E-2" })).rejects.toThrow("later claim");
  await expect(later({ seq: 3 })).rejects.toThrow("later claim");
  study.claim.claim_state.latest_version = 2;
  await expect(later()).rejects.toThrow("later claim");
  // Newly visible older evidence need not consume a slot after the saved cursor.
  expect((await later({ seq: 4 })).context.later?.findings).toHaveLength(1);
  saved.claim.items.push({ ...intermediate });
  study.claim.claim_state.latest_version = 1;
  await expect(later()).rejects.toThrow("later claim");
});

test("the selected certificate cannot bypass evidence checks by changing both saved faces", async () => {
  const { study, projected } = withCounterexample();
  const row = study.evidence.records[0];
  const entry = study.claim.items[1];
  if (!row || !entry) throw new Error("Missing fixture");
  row.publication.seq = 5;
  const check = {
    target_digest: content_digest,
    attempted_falsifier: "Try a zero divisor.",
    capable_of_failure: "The remainder could be greater than the divisor.",
    result: "survived",
    evidence: [{ evidence_id: "E-4", digest: projected.content_digest }],
  };
  for (const change of [
    {},
    { result: "fired" },
    { target_digest: `sha256:${other}` },
    { evidence: [{ evidence_id: "E-5", digest: projected.content_digest }] },
  ]) {
    const value = { ...check, ...change };
    Object.assign(row.content, { falsification_check: value });
    const payload = evidencePayload(EvidenceRequestSchema.parse(row.content), {
      class: "computation",
      flags: ["certified_requires_shape_check_plus_independent_review"],
    });
    row.publication.payload_sha256 = digest(canonicalJson(payload));
    entry.body = JSON.stringify({
      ...JSON.parse(entry.body),
      seq: 5,
      falsification_check: value,
      content_digest: `sha256:${row.publication.payload_sha256}`,
    });
    const outcome = bind({ ...study, review: undefined });
    if (Object.keys(change).length) await expect(outcome).rejects.toThrow("certificate check");
    else {
      const { context } = await outcome;
      expect(context.challenges).toHaveLength(1);
      expect(context.certificate.check).toEqual(GroundedFalsificationCheckSchema.parse(check));
      expect(context.certificate.publication.object_id).toEqual(row.publication.object_id);
    }
  }
});

test("no ambiguous publication or event can win by file order", async () => {
  const { study, challenge, projected } = withCounterexample();
  for (const change of [{ event: "event-E-2" }, { seq: 3 }]) {
    challenge.body = JSON.stringify({ ...projected, ...change });
    await expect(bind(study)).rejects.toThrow("Conflicting publication");
  }
  challenge.body = `{"direction":"supports",${JSON.stringify(projected).slice(1)}`;
  await expect(bind(study)).rejects.toThrow("Duplicate JSON member");
  challenge.body = JSON.stringify(projected);
  study.claim.items.push(challenge);
  await expect(bind(study)).rejects.toThrow("claim face must carry its exact claim once");
});

test("no stale, ambiguous, missing or cross-version join", async () => {
  const s = fixture();
  const body = s.claim.items[0];
  const row = s.evidence.records[0];
  const r = s.review.records[0];
  if (!body || !row || !r) throw new Error("Missing fixture");
  const v = r.content.verification;
  const artifact = row.content.formal_artifact;
  const t = s.reference.observation.target;
  for (const [subject, change] of [
    [body, { body: body.body.replace(" with y > 0", "") }],
    [body, { scope: "workshop" }],
    [s.claim, { items: [] }],
    [s.claim.claim_state, { stale: true }],
    [s.claim.claim_state, { disposition: "withdrawn", unchallenged: false }],
    [s.claim.claim_state, { disposition: "superseded", unchallenged: false }],
    [s.claim.claim_state, { latest_version: 2 }],
    [s.evidence, { target: "E-3" }],
    [s.evidence, { problem_id: "P-OTHER" }],
    [s.evidence, { cursor: 6 }],
    [s.evidence, { omitted: ["content_unavailable"] }],
    [row.target, { version: 2 }],
    [row.publication, { seq: 7 }],
    [row.publication, { payload_sha256: other }],
    [artifact, { source: `${source}ᵃ` }],
    [artifact, { toolchain: "Lean 4.33.0" }],
    [artifact, { declaration: "Demo" }],
    [r.publication, { sponsor_id: row.publication.sponsor_id }],
    [r.publication, { fellow_id: "F-1" }],
    [v, { artifact_digest: `sha256:${other}` }],
    [v, { target_digest: `sha256:${other}` }],
    [v.evidence, { evidence_id: "E-3" }],
    [v.evidence, { digest: `sha256:${other}` }],
    [v.statement_comparison, { statement: statement.replace(" with y > 0", "") }],
    [v.statement_comparison, { declaration: "Demo" }],
    [s.reference, { worker_sha256: other }],
    [s.reference, { requested: "Demo" }],
    [t, { name: "Demo" }],
    [t, { module: "Other" }],
    [t, { kind: "axiom" }],
    [t, { kind: "definition" }],
    [t, { occurrences: 2 }],
    [t, { unsafe: true }],
    [t, { body_present: false }],
    [t, { kernel_type: null }],
    [t, { dependencies: null }],
    [t.dependencies, { axioms: ["sorryAx"] }],
    [t.dependencies, { axioms: ["custom"] }],
    [t.dependencies, { unsafe: ["hidden"] }],
    [t.dependencies, { incomplete: ["Imported.erased"] }],
    [t.dependencies, { external: ["unknown"] }],
  ] as const) {
    const old = { ...subject };
    Object.assign(subject, change);
    await expect(bind(s)).rejects.toThrow();
    Object.assign(subject, old);
  }
  await bind(s);
});

test("a matching source digest cannot turn a definition or repeated head into a theorem", async () => {
  for (const text of [
    "def Demo.bound : Nat := 1",
    `${source}\n${source}`,
    "/- /- nested -/\ntheorem Demo.bound : True\n-/\ndef Demo.bound : Nat := 1",
    'def text := r#"\ntheorem Demo.bound : True\n"#\ndef Demo.bound : Nat := 1',
    `def Another := 1\n${source}`,
  ]) {
    const s = fixture();
    const e = s.evidence.records[0];
    if (!e) throw new Error("Missing evidence");
    e.content.formal_artifact.source = text;
    await expect(bind({ ...s, review: undefined, source_sha256: digest(text) })).rejects.toThrow(
      "explicit theorem",
    );
  }
});

test("requires a located, confirmatory certificate and an empty axiom report", async () => {
  for (const change of [
    { source: { kind: "model_memory" } },
    { source: { kind: "locator", locator: "fixture" } },
    { mode: "exploratory" },
  ]) {
    const s = fixture();
    const row = s.evidence.records[0];
    if (!row) throw new Error("Missing evidence");
    Object.assign(row.content, change);
    await expect(bind(s)).rejects.toThrow("supporting certificate");
  }
  for (const report of ["[Extra]", "no additional axioms", "no axioms reported"]) {
    const s = fixture();
    const row = s.evidence.records[0];
    if (!row) throw new Error("Missing evidence");
    row.content.formal_artifact.axiom_report = `${declaration}: ${report}`;
    await expect(bind(s)).rejects.toThrow("empty axiom report");
  }
});

test("partial or withdrawn claim text cannot bind even when the statement digest matches", async () => {
  const s = fixture();
  const claim = s.claim.items[0];
  if (!claim) throw new Error("Missing fixture");
  const original = claim.body;
  for (const marker of [
    { content_omitted: "whole-record-size-limit" },
    { scientific_status: { withdrawal: "withdrawn" } },
  ]) {
    claim.body = JSON.stringify({ ...JSON.parse(original), ...marker });
    await expect(bind(s)).rejects.toThrow("withdrawn or incomplete");
    await expect(bind({ ...s, review: undefined })).rejects.toThrow("withdrawn or incomplete");
  }
  claim.body = original;
  expect((await bind(s)).context.statement).toBe(statement);
});

test("requires intact publications on the claim page even without a supplied review", async () => {
  for (const i of [1, 2]) {
    const s = fixture();
    const item = s.claim.items[i];
    const row = i === 1 ? s.evidence.records[0] : s.review.records[0];
    if (!item || !row) throw new Error("Missing publication");
    const value = i === 1 ? { ...s, review: undefined } : s;
    await bind(value);
    const original = JSON.parse(item.body);
    for (const change of [
      { content_digest: `sha256:${other}` },
      { scientific_status: { withdrawal: "withdrawn" } },
      { content_omitted: "item_too_large" },
      { target: "C-1@2" },
      { event: "event-claim" },
      { sponsor: "U-other" },
      { seq: 5 },
      { session: "S-other" },
      { model_self_declared: "other" },
      { harness_self_declared: "other" },
      { body_md: "different" },
      i === 1 ? { formal_artifact: null } : { verification: null },
    ]) {
      item.body = JSON.stringify({ ...original, ...change });
      await expect(bind(value)).rejects.toThrow();
    }
    item.body = JSON.stringify(original);
    await bind(value);
    row.content.body_md = "different";
    item.body = JSON.stringify({ ...original, body_md: "different" });
    await expect(bind(value)).rejects.toThrow("payload digest");
    s.claim.items.splice(i, 1);
    await expect(bind(value)).rejects.toThrow("claim page publication");
  }
});

test("a replay must match every independent pin even for the same declaration count", () => {
  const expected = ReplayReference.parse(fixture().reference);
  const live = structuredClone(expected);
  const o = live.observation;
  for (const [subject, change] of [
    [live.transport, { sha256: hash }],
    [live.transport, { bytes: 3 }],
    [live.capsule, { sha256: other }],
    [live.capsule, { bytes: 3 }],
    [live, { reader_sha256: other }],
    [live, { worker_sha256: other }],
    [live, { requested: "Other" }],
    [o.verdict, { epoch: 4032000 }],
    [o.verdict, { pin_commit: other }],
    [o.verdict, { pin_tag: "v4.33.0" }],
    [o.roots, { base: other }],
    [o.roots, { result: other }],
    [o.roots, { receipt: other }],
    [o.target, { module: "Other" }],
    [o.target, { kind: "definition" }],
    [o.target, { levels: ["u"] }],
    [o.target, { reading_digest: other }],
    [o.target, { type_digest: other }],
    [o.target, { kernel_type: "different" }],
    [o.target, { dependencies: null }],
    [o, { target: null }],
  ] as const) {
    const old = { ...subject };
    Object.assign(subject, change);
    expect(() => checkReference(expected, live)).toThrow("REFERENCE_MISMATCH");
    Object.assign(subject, old);
  }
  checkReference(expected, live);
});

test("the checker must be pinned and failure states cannot carry a declaration", async () => {
  const bytes = new Uint8Array([0, 1]);
  await expect(inspect(bytes, hash, bytes, declaration)).rejects.toThrow("Unrecognized checker");
  const reference = ReplayReference.parse(fixture().reference);
  // Both are invalid. The transport gate must run before the checker.
  await expect(inspect(bytes, hash, bytes, declaration, reference)).rejects.toThrow(
    "REFERENCE_MISMATCH",
  );
  for (const name of ["", "a..b", ".a", "a.", "a\n", "x".repeat(161)])
    expect(ReplayName.safeParse(name).success).toBeFalse();
  const { verdict, target } = fixture().reference.observation;
  for (const extra of [
    { status: "inconclusive", authority: false, verified_so_far: 0, reason: "budget" },
    { status: "malformed", authority: false, error_kind: "truncated", detail: "input" },
    { status: "rejected", authority: true, rejection_count: 1, first_rejection: "bad" },
  ]) {
    const failure = { schema: verdict.schema, ...LEAN_PIN, accepted: false, ...extra };
    expect(JudgeOutput.safeParse({ verdict: failure }).success).toBeTrue();
    expect(JudgeOutput.safeParse({ verdict: failure, target }).success).toBeFalse();
  }
  expect(JudgeOutput.safeParse(fixture().reference.observation).success).toBeTrue();
});
