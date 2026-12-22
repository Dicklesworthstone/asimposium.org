import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import {
  ClaimCitationCslSchema,
  ClaimDependencyPinsSchema,
  ClaimFaceQuerySchema,
  ClaimFaceResponseSchema,
  ExportCheckpointBundleSchema,
  LedgerContractsSchema,
  ProblemEventTailControlSchema,
  ProblemEventTailQuerySchema,
  ProblemEventTailResponseSchema,
  ProblemFaceResponseSchema,
  ProblemFullResponseSchema,
  ProblemIndexEntrySchema,
  ProblemsIndexQuerySchema,
  ProblemsIndexResponseSchema,
  PublicClaimTargetSchema,
  PublicLedgerEventSchema,
  PublicLedgerProblemIdSchema,
} from "../../src/ledger.ts";
import { ProblemDocumentSchema } from "../../src/problem.ts";

test("export checkpoint bundles state their bounded scope and independent trust requirement", async () => {
  const good = await fixture(
    new URL("../fixtures/valid/ledger-export-checkpoints.json", import.meta.url),
  );
  const bad = await fixture(
    new URL("../fixtures/invalid/ledger-export-checkpoints.json", import.meta.url),
  );
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/ledger.schema.json", import.meta.url), "utf8"),
  );
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  const published = ajv.compile(schema.properties.export_checkpoint_bundle);
  const bundle = ExportCheckpointBundleSchema.parse(good);
  for (const value of [bundle, { ...bundle, through: 0, keys: [], signatures: [] }]) {
    expect(ExportCheckpointBundleSchema.safeParse(value).success).toBe(true);
    expect(published(value)).toBe(true);
  }
  for (const value of [
    bad,
    { ...bundle, signed_material: "entire-export" },
    { ...bundle, through: Number.MAX_SAFE_INTEGER + 1 },
    { ...bundle, signatures: Array(17).fill(bundle.signatures[0]) },
    { ...bundle, authenticated: true },
  ]) {
    expect(ExportCheckpointBundleSchema.safeParse(value).success).toBe(false);
    expect(published(value)).toBe(false);
  }
  // Relational constraints are checked by the canonical Zod contract and
  // again against the actual export's chain, not asserted by JSON Schema.
  for (const value of [
    { ...bundle, through: 1 },
    { ...bundle, keys: [] },
    { ...bundle, keys: [...bundle.keys, ...bundle.keys] },
    { ...bundle, signatures: [...bundle.signatures, ...bundle.signatures] },
  ])
    expect(ExportCheckpointBundleSchema.safeParse(value).success).toBe(false);
});

test("problem digests require public lifecycle state in Zod and generated JSON Schema", async () => {
  const good = await fixture(
    new URL("../fixtures/valid/ledger-problem-face.json", import.meta.url),
  );
  const bad = await fixture(
    new URL("../fixtures/invalid/ledger-problem-status.json", import.meta.url),
  );
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/ledger.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(schema.properties.problem_face_response);
  const parsed = ProblemFaceResponseSchema.parse(good);
  for (const status of [
    "sharpening",
    "active",
    "dormant",
    "under-result-review",
    "resolved",
    "retired",
  ]) {
    const face = { ...parsed, problem_status: status };
    expect(ProblemFaceResponseSchema.safeParse(face).success).toBe(true);
    expect(published(face)).toBe(true);
  }
  for (const face of [
    bad,
    ...[undefined, null, "private-draft", "proved", "open", "<script>"].map((problem_status) => ({
      ...parsed,
      problem_status,
    })),
  ]) {
    expect(ProblemFaceResponseSchema.safeParse(face).success).toBe(false);
    expect(published(face)).toBe(false);
  }
});

test("claim snapshot cursor query has the same canonical bounded grammar in Zod and JSON Schema", async () => {
  const good = await fixture(
    new URL("../fixtures/valid/ledger-claim-face-query.json", import.meta.url),
  );
  const bad = await fixture(
    new URL("../fixtures/invalid/ledger-claim-face-query.json", import.meta.url),
  );
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/ledger.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(schema.properties.claim_face_query);
  for (const value of [good, {}, { through: "0" }, { through: "999999999999999" }]) {
    expect(ClaimFaceQuerySchema.safeParse(value).success).toBe(true);
    expect(published(value)).toBe(true);
  }
  for (const value of [
    bad,
    { through: ["1", "2"] },
    { through: 42 },
    { through: null },
    ...["", "-1", "+1", "1.0", "1e2", " 1", "1\n", "9007199254740992"].map((through) => ({
      through,
    })),
    { through: "42", workshop: true },
  ]) {
    expect(ClaimFaceQuerySchema.safeParse(value).success).toBe(false);
    expect(published(value)).toBe(false);
  }
});

test("dependency publications require bounded exact versions and public content identities", async () => {
  const good = ClaimDependencyPinsSchema.parse(
    await fixture(new URL("../fixtures/valid/ledger-claim-dependencies.json", import.meta.url)),
  );
  const invalid = await fixture(
    new URL("../fixtures/invalid/ledger-claim-dependency-unpinned.json", import.meta.url),
  );
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/ledger.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(schema.properties.claim_dependency_pins);
  expect(published(good)).toBe(true);
  for (const value of [
    invalid,
    [{ ...good[0], version: 0 }],
    [{ ...good[0], version: 9007199254740992 }],
    [{ ...good[0], payload_digest: "unknown" }],
    [{ ...good[0], workshop: "private" }],
    Array(17).fill(good[0]),
  ]) {
    expect(ClaimDependencyPinsSchema.safeParse(value).success).toBe(false);
    expect(published(value)).toBe(false);
  }
  expect(ClaimDependencyPinsSchema.safeParse([...good, ...good]).success).toBe(false);
  expect(ClaimDependencyPinsSchema.parse([])).toEqual([]);
});

test("claim citation exports require an exact public version and real calendar dates", async () => {
  const good = ClaimCitationCslSchema.parse(
    await fixture(new URL("../fixtures/valid/ledger-claim-citation.json", import.meta.url)),
  );
  expect(
    ClaimCitationCslSchema.safeParse(
      await fixture(
        new URL("../fixtures/invalid/ledger-claim-citation-unpinned.json", import.meta.url),
      ),
    ).success,
  ).toBe(false);
  for (const patch of [
    { accessed: { "date-parts": [[2026, 2, 30]] } },
    { URL: "https://example.org/p/P-CALIBRATION/claims/C-1@2" },
    { workshop: "private material" },
  ])
    expect(ClaimCitationCslSchema.safeParse({ ...good, ...patch }).success).toBe(false);
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/ledger.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(schema.properties.claim_citation_csl);
  expect(published(good)).toBe(true);
  for (const patch of [
    { URL: good.URL.replace("@2", "") },
    { author: [] },
    { author: [...good.author, ...good.author] },
    { accessed: { "date-parts": [[2026, 9]] } },
    { accessed: { "date-parts": [[2026, 9, 8, 0]] } },
  ]) {
    expect(ClaimCitationCslSchema.safeParse({ ...good, ...patch }).success).toBe(false);
    expect(published({ ...good, ...patch })).toBe(false);
  }
});

test("problem formulation items agree with the published schema and retain untrusted versioned identities", async () => {
  const good = await fixture(
    new URL("../fixtures/valid/ledger-problem-formulation.json", import.meta.url),
  );
  const bad = await fixture(
    new URL("../fixtures/invalid/ledger-problem-formulation.json", import.meta.url),
  );
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/ledger.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(schema.properties.problem_face_response);
  const parsed = ProblemFaceResponseSchema.parse(good);
  expect(published(good)).toBe(true);
  expect(ProblemFaceResponseSchema.safeParse(bad).success).toBe(false);
  expect(published(bad)).toBe(false);
  const trustedReview = await fixture(
    new URL("../fixtures/invalid/ledger-statement-review-untrusted.json", import.meta.url),
  );
  expect(ProblemFaceResponseSchema.safeParse(trustedReview).success).toBe(false);
  expect(published(trustedReview)).toBe(false);
  const review = parsed.items.find((item) => item.kind === "statement-review");
  expect(review).toBeDefined();
  for (const patch of [
    { id: "SR-0" },
    { scope: "workshop" },
    { untrusted: false },
    { next_actions: [] },
  ]) {
    const invalid = { ...parsed, items: [{ ...review, ...patch }] };
    expect(ProblemFaceResponseSchema.safeParse(invalid).success).toBe(false);
    expect(published(invalid)).toBe(false);
  }
  for (const patch of [
    { scope: "workshop" },
    { untrusted: false },
    { id: "S@0-title" },
    { id: "S@2-statement" },
    { kind: "system" },
    { next_actions: [] },
  ]) {
    const invalid = { ...parsed, items: [{ ...parsed.items[0], ...patch }] };
    expect(ProblemFaceResponseSchema.safeParse(invalid).success).toBe(false);
    expect(published(invalid)).toBe(false);
  }
  for (const suffix of ["scope", "out-of-scope", "success-criteria"] as const) {
    const item = {
      ...parsed.items[0],
      kind: `problem-${suffix}`,
      id: `S@2-${suffix}`,
      body: "Exact authored research boundary.",
    };
    const boundedFace = { ...parsed, items: [item] };
    expect(ProblemFaceResponseSchema.safeParse(boundedFace).success).toBe(true);
    expect(published(boundedFace)).toBe(true);
    for (const patch of [
      { id: `S@0-${suffix}` },
      { id: "S@2-title" },
      { body: undefined },
      { why_included: undefined },
      { scope: "workshop" },
      { untrusted: false },
    ]) {
      const invalid = { ...parsed, items: [{ ...item, ...patch }] };
      expect(ProblemFaceResponseSchema.safeParse(invalid).success).toBe(false);
      expect(published(invalid)).toBe(false);
    }
  }
});

test("public exact claim faces reject private material, asserted truth and inconsistent pins", async () => {
  const good = ClaimFaceResponseSchema.parse(
    await fixture(new URL("../fixtures/valid/ledger-claim-face.json", import.meta.url)),
  );
  expect(good.items.some((item) => item.kind === "claim-proof-gap")).toBe(true);
  const gap = good.items.find((item) => item.kind === "claim-proof-gap");
  if (gap === undefined) throw new Error("Missing proof-gap fixture");
  const detail = good.items.find((item) => item.kind === "claim-detail");
  if (detail === undefined) throw new Error("Missing claim fixture");
  const bounded = [
    detail,
    ...Array.from({ length: 20 }, (_, index) => ({
      ...gap,
      kind: "claim-dependency",
      id: `C-${index + 2}@1`,
    })),
    ...Array.from({ length: 20 }, (_, index) => ({
      ...gap,
      kind: "claim-evidence",
      id: `E-${index + 1}`,
    })),
    ...Array.from({ length: 20 }, (_, index) => ({
      ...gap,
      kind: "claim-review",
      id: `R-${index + 1}`,
    })),
    ...Array.from({ length: 8 }, (_, index) => ({ ...gap, id: `G-${index + 1}` })),
  ];
  expect(bounded).toHaveLength(69);
  expect(ClaimFaceResponseSchema.safeParse({ ...good, items: bounded }).success).toBe(true);
  expect(
    ClaimFaceResponseSchema.safeParse({ ...good, items: [...bounded, { ...gap, id: "G-9" }] })
      .success,
  ).toBe(false);
  for (const patch of [
    { scope: "workshop" },
    { untrusted: false },
    { kind: "invented-gap-kind" },
  ]) {
    expect(
      ClaimFaceResponseSchema.safeParse({
        ...good,
        items: good.items.map((item) => (item.id === gap.id ? { ...item, ...patch } : item)),
      }).success,
    ).toBe(false);
  }
  expect(
    ClaimFaceResponseSchema.safeParse(
      await fixture(
        new URL("../fixtures/invalid/ledger-claim-face-workshop.json", import.meta.url),
      ),
    ).success,
  ).toBe(false);
  for (const change of [
    { disposition: "proved" },
    { version: 3 },
    { disposition: "strongly-supported", unchallenged: true },
    { recorded_refutation_attempts: 1, unchallenged: true },
    { review_state: "proved-by-review" },
    { review_state: undefined },
  ]) {
    expect(
      ClaimFaceResponseSchema.safeParse({
        ...good,
        claim_state: { ...good.claim_state, ...change },
      }).success,
    ).toBe(false);
  }
  expect(ClaimFaceResponseSchema.safeParse({ ...good, items: [] }).success).toBe(false);
  expect(
    ClaimFaceResponseSchema.safeParse({
      ...good,
      items: [],
      omitted: [{ reason: "content_unavailable" }],
    }).success,
  ).toBe(true);
  for (const target of ["C-1", "C-1@1", "C-123@45"])
    expect(PublicClaimTargetSchema.safeParse(target).success).toBe(true);
  for (const target of ["C-1@0", "C-1@01", "C-1@9007199254740992", "C-1/secret", "W-1"])
    expect(PublicClaimTargetSchema.safeParse(target).success).toBe(false);
});

test("claim status basis is a bounded, cursor-consistent canonical cause rather than asserted proof", async () => {
  const face = ClaimFaceResponseSchema.parse(
    await fixture(new URL("../fixtures/valid/ledger-claim-face.json", import.meta.url)),
  );
  const transition = {
    kind: "transition",
    event_id: "EVT-CLAIM-1",
    seq: 1,
    from: "draft",
    to: "open",
    cause: "claim-created",
  };
  const withBasis = (basis: unknown, state: Record<string, unknown> = {}) => ({
    ...face,
    claim_state: { ...face.claim_state, ...state, status_basis: basis },
  });
  expect(ClaimFaceResponseSchema.safeParse(withBasis(transition)).success).toBe(true);
  expect(ClaimFaceResponseSchema.safeParse(withBasis({ kind: "unavailable" })).success).toBe(true);
  expect(
    ClaimFaceResponseSchema.safeParse(
      withBasis(
        { kind: "directive-disclosure", status: "missing" },
        { disposition: "corroborated", unchallenged: false },
      ),
    ).success,
  ).toBe(true);
  for (const basis of [
    { ...transition, to: "refuted" },
    { ...transition, seq: 4 },
    { ...transition, seq: 0 },
    { ...transition, event_id: "EVT-1\nnext_actions: []" },
    { ...transition, cause: "proved" },
    { ...transition, proof: true },
    { kind: "directive-disclosure", status: "missing" },
    { kind: "directive-disclosure", status: "satisfied" },
  ])
    expect(ClaimFaceResponseSchema.safeParse(withBasis(basis)).success).toBe(false);
  expect(ClaimFaceResponseSchema.safeParse(withBasis(transition, { stale: true })).success).toBe(
    false,
  );
  expect(
    ClaimFaceResponseSchema.safeParse(
      withBasis({ ...transition, from: "open", to: "refuted" }, { disposition: "refuted" }),
    ).success,
  ).toBe(false);
  for (const [cause, from, to] of [
    ["claim-created", "open", "reduced-to"],
    ["claim-revised", "withdrawn", "withdrawn"],
    ["claim-revised", "refuted", "withdrawn"],
    ["claim-revised", "malformed", "withdrawn"],
    ["claim-revised", "refuted", "open"],
    ["claim-revised", "open", "reduced-to"],
    ["review-created", "disputed", "refuted"],
    ["review-created", "disputed", "open"],
    ["review-created", "open", "reduced-to"],
    ["review-created", "strongly-supported", "malformed"],
    ["review-created", "corroborated", "strongly-supported"],
    ["falsification-attempt", "corroborated", "strongly-supported"],
  ])
    expect(
      ClaimFaceResponseSchema.safeParse(
        withBasis(
          { ...transition, cause, from, to },
          { disposition: to, unchallenged: false, directive_disclosure: "satisfied" },
        ),
      ).success,
    ).toBe(true);
  for (const [cause, from, to] of [
    ["review-created", "strongly-supported", "corroborated"],
    ["review-created", "disputed", "corroborated"],
    ["review-created", "refuted", "open"],
    ["review-created", "malformed", "open"],
    ["review-created", "withdrawn", "open"],
    ["review-created", "open", "strongly-supported"],
    ["review-created", "open", "refuted"],
    ["claim-reduced", "disputed", "reduced-to"],
    ["falsification-attempt", "open", "strongly-supported"],
  ])
    expect(
      ClaimFaceResponseSchema.safeParse(
        withBasis(
          { ...transition, cause, from, to },
          { disposition: to, unchallenged: false, directive_disclosure: "satisfied" },
        ),
      ).success,
    ).toBe(false);
  expect(
    ClaimFaceResponseSchema.safeParse(
      await fixture(new URL("../fixtures/invalid/ledger-claim-face-basis.json", import.meta.url)),
    ).success,
  ).toBe(false);
});

const VALID_INDEX = new URL("../fixtures/valid/ledger-problems-index.json", import.meta.url);
const INVALID_INDEX = new URL(
  "../fixtures/invalid/ledger-problems-index-no-omitted.json",
  import.meta.url,
);
const VALID_PROBLEM_FACE = new URL("../fixtures/valid/ledger-problem-face.json", import.meta.url);
const INVALID_WORKSHOP_FACE = new URL(
  "../fixtures/invalid/ledger-problem-face-workshop-item.json",
  import.meta.url,
);

async function fixture(url: URL): Promise<unknown> {
  try {
    return JSON.parse(await Bun.file(url).text()) as unknown;
  } catch {
    throw new Error("synthetic ledger fixture is not valid JSON");
  }
}

test("the problems index accepts the valid fixture and requires omitted[]", async () => {
  const parsed = ProblemsIndexResponseSchema.safeParse(await fixture(VALID_INDEX));
  expect(parsed.success).toBe(true);

  // omitted[] is mandatory: an index that does not say what it left out is
  // not a valid face, even when the list itself is well-formed.
  expect(ProblemsIndexResponseSchema.safeParse(await fixture(INVALID_INDEX)).success).toBe(false);
});

test("problem-index continuation query and response agree with the served schema", async () => {
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/ledger.schema.json", import.meta.url), "utf8"),
  );
  const query = new Ajv2020({ strict: true }).compile(schema.properties.problems_index_query);
  const response = new Ajv2020({ strict: true }).compile(schema.properties.problems_index_response);
  const good = await fixture(
    new URL("../fixtures/valid/ledger-problems-index-query.json", import.meta.url),
  );
  const bad = await fixture(
    new URL("../fixtures/invalid/ledger-problems-index-query.json", import.meta.url),
  );
  for (const value of [
    {},
    good,
    { after: "P-a:b.c_4" },
    { snapshot: "0" },
    { snapshot: "999999999999999" },
  ]) {
    expect(query(value)).toBe(true);
    expect(ProblemsIndexQuerySchema.safeParse(value).success).toBe(true);
  }
  for (const value of [
    bad,
    { after: "" },
    { after: ["P-A", "P-B"] },
    { after: "../private" },
    { after: "P--A" },
    { after: "x".repeat(129) },
    await fixture(
      new URL("../fixtures/invalid/ledger-problems-index-snapshot-query.json", import.meta.url),
    ),
    { snapshot: 42 },
    { snapshot: "1000000000000000" },
    { snapshot: "-1" },
    { snapshot: "1e3" },
    { snapshot: "1\n" },
    { snapshot: "1\r\n" },
    { snapshot: ["1", "2"] },
  ]) {
    expect(query(value)).toBe(false);
    expect(ProblemsIndexQuerySchema.safeParse(value).success).toBe(false);
  }
  const invalidCursor = await fixture(
    new URL("../fixtures/invalid/ledger-problems-index-cursor.json", import.meta.url),
  );
  expect(response(invalidCursor)).toBe(false);
  expect(ProblemsIndexResponseSchema.safeParse(invalidCursor).success).toBe(false);
  const invalidSnapshot = await fixture(
    new URL("../fixtures/invalid/ledger-problems-index-snapshot.json", import.meta.url),
  );
  expect(response(invalidSnapshot)).toBe(false);
  expect(ProblemsIndexResponseSchema.safeParse(invalidSnapshot).success).toBe(false);
  for (const snapshot of [0, 999_999_999_999_999]) {
    const value = { problems: [], snapshot, omitted: [] };
    expect(response(value)).toBe(true);
    expect(ProblemsIndexResponseSchema.safeParse(value).success).toBe(true);
  }
  expect(response(await fixture(VALID_INDEX))).toBe(true);
  expect(
    ProblemDocumentSchema.safeParse(
      await fixture(new URL("../fixtures/valid/ledger-problems-index-error.json", import.meta.url)),
    ).success,
  ).toBe(true);
  expect(
    ProblemDocumentSchema.safeParse(
      await fixture(
        new URL("../fixtures/invalid/ledger-problems-index-error.json", import.meta.url),
      ),
    ).success,
  ).toBe(false);
});

test("index metadata agrees with JSON Schema and refuses private or invented lifecycle states", async () => {
  const good = ProblemsIndexResponseSchema.parse(await fixture(VALID_INDEX));
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/ledger.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(
    schema.properties.problems_index_response,
  );
  expect(published(good)).toBe(true);
  const invalid = await fixture(
    new URL("../fixtures/invalid/ledger-problems-index-status.json", import.meta.url),
  );
  expect(published(invalid)).toBe(false);
  expect(ProblemsIndexResponseSchema.safeParse(invalid).success).toBe(false);
  const row = good.problems[0];
  for (const patch of [
    { status: "proved" },
    { status: "private-draft" },
    { title: "" },
    { title: "x".repeat(121) },
    { status: undefined },
  ]) {
    const candidate = { ...good, problems: [{ ...row, ...patch }] };
    expect(published(candidate)).toBe(false);
    expect(ProblemsIndexResponseSchema.safeParse(candidate).success).toBe(false);
  }
  for (const status of [
    "sharpening",
    "active",
    "dormant",
    "under-result-review",
    "resolved",
    "retired",
  ]) {
    const candidate = { ...good, problems: [{ ...row, status, title: null }] };
    expect(published(candidate)).toBe(true);
    expect(ProblemsIndexResponseSchema.safeParse(candidate).success).toBe(true);
  }
});

test("the index rejects a hostile markdown-structural id (gfbc golden)", async () => {
  const HOSTILE_INDEX = new URL(
    "../fixtures/invalid/ledger-problems-index-hostile-id.json",
    import.meta.url,
  );
  expect(ProblemsIndexResponseSchema.safeParse(await fixture(HOSTILE_INDEX)).success).toBe(false);
});

test("the index rejects extra fields and malformed entries", () => {
  expect(
    ProblemsIndexResponseSchema.safeParse({ problems: [], omitted: [], extra: true }).success,
  ).toBe(false);
  expect(
    ProblemsIndexResponseSchema.safeParse({
      problems: [{ id: "P-1", public_seq: -1, created_at: "x", updated_at: "y" }],
      omitted: [],
    }).success,
  ).toBe(false);
});

test("the problem face accepts the golden fixture and refuses workshop leakage", async () => {
  expect(ProblemFaceResponseSchema.safeParse(await fixture(VALID_PROBLEM_FACE)).success).toBe(true);
  expect(ProblemFaceResponseSchema.safeParse(await fixture(INVALID_WORKSHOP_FACE)).success).toBe(
    false,
  );
});

test("the public face cannot claim trusted items, unsafe actions, or composer-only token fields", async () => {
  const valid = (await fixture(VALID_PROBLEM_FACE)) as {
    items: Array<Record<string, unknown>>;
    next_actions: Array<Record<string, unknown>>;
  };
  const trusted = structuredClone(valid);
  if (trusted.items[0] !== undefined) trusted.items[0].untrusted = false;
  expect(ProblemFaceResponseSchema.safeParse(trusted).success).toBe(false);

  const posting = structuredClone(valid);
  if (posting.next_actions[0] !== undefined) posting.next_actions[0].method = "POST";
  expect(ProblemFaceResponseSchema.safeParse(posting).success).toBe(false);

  const encodedQuery = structuredClone(valid);
  if (encodedQuery.next_actions[0] !== undefined) {
    encodedQuery.next_actions[0].url = "/problems.json?after=P-A%20B";
  }
  expect(ProblemFaceResponseSchema.safeParse(encodedQuery).success).toBe(true);

  for (const url of [
    "https://attacker.example/collect",
    "//attacker.example/collect",
    "/../internal/health",
    "/%2e%2e/internal/health",
    "/p/P-4DSP.md#forged",
    "/p/P-4DSP.md `forged`",
  ]) {
    const unsafeAction = structuredClone(valid);
    if (unsafeAction.next_actions[0] !== undefined) unsafeAction.next_actions[0].url = url;
    expect(ProblemFaceResponseSchema.safeParse(unsafeAction).success, url).toBe(false);
  }

  const tokenBearing = structuredClone(valid);
  if (tokenBearing.items[0] !== undefined) tokenBearing.items[0].tokens = 1;
  expect(ProblemFaceResponseSchema.safeParse(tokenBearing).success).toBe(false);

  const nonClaimId = structuredClone(valid);
  if (nonClaimId.items[0] !== undefined) nonClaimId.items[0].id = "H-7@2";
  expect(ProblemFaceResponseSchema.safeParse(nonClaimId).success).toBe(false);

  const longestClaimId = structuredClone(valid);
  if (longestClaimId.items[0] !== undefined) {
    longestClaimId.items[0].id = `C-${"1".repeat(126)}`;
  }
  expect(ProblemFaceResponseSchema.safeParse(longestClaimId).success).toBe(true);

  const oversizedClaimId = structuredClone(valid);
  if (oversizedClaimId.items[0] !== undefined) {
    oversizedClaimId.items[0].id = `C-${"1".repeat(127)}`;
  }
  expect(ProblemFaceResponseSchema.safeParse(oversizedClaimId).success).toBe(false);

  const duplicate = structuredClone(valid);
  const first = duplicate.items[0];
  if (first !== undefined) duplicate.items.push(structuredClone(first));
  expect(ProblemFaceResponseSchema.safeParse(duplicate).success).toBe(false);
});

test("the published ledger schema preserves the public face safety boundary", async () => {
  const generated = JSON.parse(
    readFileSync(new URL("../../generated/ledger.schema.json", import.meta.url), "utf8"),
  ) as {
    properties: {
      problem_face_response: {
        properties: {
          problem: { maxLength?: number; pattern?: string };
          items: {
            maxItems?: number;
            items: {
              oneOf: {
                properties: {
                  kind: { const?: string };
                  id: { maxLength?: number; pattern?: string };
                  scope: { const?: string };
                  untrusted: { const?: boolean };
                  tokens?: unknown;
                };
                additionalProperties?: boolean;
              }[];
            };
          };
          next_actions: {
            items: {
              properties: {
                method: { const?: string };
                url: { maxLength?: number; pattern?: string };
              };
            };
          };
        };
      };
      problem_index_entry: {
        properties: {
          created_at: { pattern?: string };
        };
      };
    };
  };
  const face = generated.properties.problem_face_response.properties;
  const action = face.next_actions.items.properties;
  expect(action.method.const).toBe("GET");
  expect(action.url.maxLength).toBe(400);
  expect(typeof action.url.pattern).toBe("string");
  const publishedPath = new RegExp(action.url.pattern as string);
  expect(publishedPath.test("/problems.json?after=P-A%20B")).toBe(true);
  for (const unsafe of [
    "https://attacker.example/collect",
    "//attacker.example/collect",
    "/../internal/health",
    "/%2e%2e/internal/health",
    "/p/P-4DSP.md#forged",
    "/p/P-4DSP.md `forged`",
  ]) {
    expect(publishedPath.test(unsafe), unsafe).toBe(false);
  }

  expect(face.problem.maxLength).toBe(128);
  expect(typeof face.problem.pattern).toBe("string");
  const publishedProblemId = new RegExp(face.problem.pattern as string);
  expect(publishedProblemId.test("P-alpha")).toBe(true);
  expect(publishedProblemId.test("P-X--FORGED")).toBe(false);

  const variants = face.items.items.oneOf;
  expect(variants.map((variant) => variant.properties.kind.const)).toEqual([
    "claim",
    "result-review",
    "problem-resolution",
    "statement-review",
    "problem-title",
    "problem-statement",
    "problem-falsifier",
    "problem-motivation",
    "problem-scope",
    "problem-out-of-scope",
    "problem-success-criteria",
    "problem-distinct-because",
    "guardrail-formulation",
    "guardrail-distinctions",
    "guardrail-references",
    "guardrail-banner",
  ]);
  const claimItem = variants[0];
  if (claimItem === undefined) throw new Error("Published schema has no claim item");
  const itemId = claimItem.properties.id;
  expect(face.items.maxItems).toBe(200);
  expect(claimItem.properties.kind.const).toBe("claim");
  for (const variant of variants) {
    expect(variant.properties.scope.const).toBe("ledger");
    expect(variant.properties.untrusted.const).toBe(true);
    expect("tokens" in variant.properties).toBe(false);
    expect(variant.additionalProperties).toBe(false);
  }
  expect(itemId.maxLength).toBe(128);
  expect(typeof itemId.pattern).toBe("string");
  const publishedItemId = new RegExp(itemId.pattern as string);
  expect(publishedItemId.test("C-7")).toBe(true);
  expect(publishedItemId.test("H-7@2")).toBe(false);

  const createdAt = generated.properties.problem_index_entry.properties.created_at;
  expect(typeof createdAt.pattern).toBe("string");
  const publishedTimestamp = new RegExp(createdAt.pattern as string);
  expect(publishedTimestamp.test("2026-08-14T23:59:59.999Z")).toBe(true);
  expect(publishedTimestamp.test("2026-99-14T00:00:00.000Z")).toBe(false);
  expect(publishedTimestamp.test("2026-08-14T24:00:00.000Z")).toBe(false);

  // Differentially pin every safety rule representable in Draft 2020-12.
  // The Zod-only real-instant round trip and uniqueness-by-item-id refinements
  // remain covered by the runtime cases above; standard JSON Schema cannot
  // compare two array members' id properties.
  const index = (await fixture(VALID_INDEX)) as { problems: unknown[] };
  const problemFace = await fixture(VALID_PROBLEM_FACE);
  const valid = {
    problem_index_entry: index.problems[0],
    problems_index_response: index,
    problem_face_response: problemFace,
    claim_face_response: await fixture(
      new URL("../fixtures/valid/ledger-claim-face.json", import.meta.url),
    ),
  };
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  const validatePublished = ajv.compile(generated as object);
  expect(LedgerContractsSchema.safeParse(valid).success).toBe(true);
  expect(validatePublished(valid), JSON.stringify(validatePublished.errors)).toBe(true);

  const claimFace = ClaimFaceResponseSchema.parse(valid.claim_face_response);
  const detail = claimFace.items.find((item) => item.kind === "claim-detail");
  if (detail === undefined) throw new Error("Missing exact claim fixture");
  const maxClaimItems = [
    detail,
    ...(["claim-dependency", "claim-evidence", "claim-review"] as const).flatMap((kind, group) =>
      Array.from({ length: 20 }, (_, index) => ({
        ...detail,
        kind,
        id: kind === "claim-dependency" ? `C-${index + 2}@1` : `I-${group}-${index}`,
        body: "Published record.",
      })),
    ),
    ...Array.from({ length: 8 }, (_, index) => ({
      ...detail,
      kind: "claim-proof-gap",
      id: `G-${index + 1}`,
      body: "Open obligation.",
    })),
  ];
  const maxClaimFace = { ...valid, claim_face_response: { ...claimFace, items: maxClaimItems } };
  expect(maxClaimItems).toHaveLength(69);
  expect(LedgerContractsSchema.safeParse(maxClaimFace).success).toBe(true);
  expect(validatePublished(maxClaimFace), JSON.stringify(validatePublished.errors)).toBe(true);

  const expectBothReject = (candidate: unknown, label: string): void => {
    expect(LedgerContractsSchema.safeParse(candidate).success, `Zod: ${label}`).toBe(false);
    expect(validatePublished(candidate), `JSON Schema: ${label}`).toBe(false);
  };
  const withFace = (faceValue: unknown): Record<string, unknown> => ({
    ...valid,
    problem_face_response: faceValue,
  });

  expectBothReject(
    {
      ...valid,
      claim_face_response: {
        ...claimFace,
        items: [...maxClaimItems, { ...detail, kind: "claim-proof-gap", id: "G-9" }],
      },
    },
    "claim item count exceeds producer bounds",
  );

  expectBothReject(withFace(await fixture(INVALID_WORKSHOP_FACE)), "workshop item");
  expectBothReject(
    {
      ...valid,
      claim_face_response: await fixture(
        new URL("../fixtures/invalid/ledger-claim-face-workshop.json", import.meta.url),
      ),
    },
    "private exact-claim item",
  );
  for (const [label, mutate] of [
    [
      "trusted item",
      (face: { items: Array<Record<string, unknown>> }) => {
        if (face.items[0] !== undefined) face.items[0].untrusted = false;
      },
    ],
    [
      "composer token field",
      (face: { items: Array<Record<string, unknown>> }) => {
        if (face.items[0] !== undefined) face.items[0].tokens = 1;
      },
    ],
    [
      "non-claim item id",
      (face: { items: Array<Record<string, unknown>> }) => {
        if (face.items[0] !== undefined) face.items[0].id = "H-7@2";
      },
    ],
    [
      "POST action",
      (face: { next_actions: Array<Record<string, unknown>> }) => {
        if (face.next_actions[0] !== undefined) face.next_actions[0].method = "POST";
      },
    ],
    [
      "external action",
      (face: { next_actions: Array<Record<string, unknown>> }) => {
        if (face.next_actions[0] !== undefined) {
          face.next_actions[0].url = "https://attacker.example/collect";
        }
      },
    ],
  ] as const) {
    const face = structuredClone(problemFace) as {
      items: Array<Record<string, unknown>>;
      next_actions: Array<Record<string, unknown>>;
    };
    mutate(face);
    expectBothReject(withFace(face), label);
  }

  const unsafeProblem = structuredClone(valid) as {
    problem_index_entry: Record<string, unknown>;
  };
  unsafeProblem.problem_index_entry.id = "P-X--FORGED";
  expectBothReject(unsafeProblem, "renderer-unsafe problem id");

  const invalidTimestamp = structuredClone(valid) as {
    problem_index_entry: Record<string, unknown>;
  };
  invalidTimestamp.problem_index_entry.created_at = "2026-99-14T00:00:00.000Z";
  expectBothReject(invalidTimestamp, "out-of-range timestamp");
});

test("the public ledger id grammar is renderer-safe without rewriting Krater's full ingress law", () => {
  for (const valid of ["P-4DSP", "P-alpha", "problem.v2:branch_1"]) {
    expect(PublicLedgerProblemIdSchema.safeParse(valid).success, valid).toBe(true);
  }
  for (const invalid of ["P-X--FORGED", "-leading", ".leading", "x".repeat(129)]) {
    expect(PublicLedgerProblemIdSchema.safeParse(invalid).success, invalid).toBe(false);
  }
});

test("every contract-valid entry has an unambiguous bounded markdown row", () => {
  // The markdown face renders `- \`${id}\` — seq N, opened TS, updated TS`.
  // Hostile identifiers and timestamps — newlines that would forge extra listing rows, backticks
  // that would escape the id code span, control text, non-canonical
  // timestamps — are contract-invalid, so the mounted reader refuses the row
  // instead of interpolating it (asimposiumorg-gfbc).
  const canonical = {
    id: "P-4DSP",
    title: "Finite periods",
    status: "active",
    public_seq: 1,
    created_at: "2026-08-14T00:00:00.000Z",
    updated_at: "2026-08-14T00:00:00.000Z",
  };
  expect(ProblemIndexEntrySchema.safeParse(canonical).success).toBe(true);
  expect(
    ProblemIndexEntrySchema.safeParse({
      ...canonical,
      created_at: "2024-02-29T23:59:59.999Z",
      updated_at: "2024-02-29T23:59:59.999Z",
    }).success,
  ).toBe(true);
  const hostileIds = [
    "P-X\n- `P-FORGED` — forged row",
    "P-X\rsecond row",
    "P-X` — seq 9",
    "`P-BACKTICK`",
    "P-SPACE SPACE",
    "P-Control\u0000NUL",
    "P-ESC\u001B[31mred",
    "",
    ".leading-dot",
    "-leading-dash",
    "a".repeat(129),
  ];
  for (const id of hostileIds) {
    expect(ProblemIndexEntrySchema.safeParse({ ...canonical, id }).success).toBe(false);
  }
  const hostileTimestamps = [
    "2026-08-14T00:00:00Z",
    "2026-08-14T00:00:00.000+00:00",
    "2026-99-14T00:00:00.000Z",
    "2026-08-14T24:00:00.000Z",
    "2026-02-30T00:00:00.000Z",
    "2025-02-29T00:00:00.000Z",
    "not-a-timestamp",
    "2026-08-14T00:00:00.000Z\nforged",
    "x",
    "",
  ];
  for (const field of ["created_at", "updated_at"] as const) {
    for (const value of hostileTimestamps) {
      expect(ProblemIndexEntrySchema.safeParse({ ...canonical, [field]: value }).success).toBe(
        false,
      );
    }
  }
});

test("the ledger root schema positively carries both index faces and the problem digest", async () => {
  const index = await fixture(VALID_INDEX);
  const indexEntry = (index as { problems: unknown[] }).problems[0];
  expect(
    LedgerContractsSchema.safeParse({
      problem_index_entry: indexEntry,
      problems_index_response: index,
      problem_face_response: await fixture(VALID_PROBLEM_FACE),
    }).success,
  ).toBe(true);
});

test("event tail contracts validate valid payloads and reject malformed ones", () => {
  const validEvent = {
    id: "evt-01ARZ3NDEKTSV4RRFFQ69G5FAV",
    seq: 1,
    type: "problem.statement-revised",
    object_id: "P-4DSP",
    created_at: "2026-08-19T00:00:07.000Z",
  };
  expect(PublicLedgerEventSchema.safeParse(validEvent).success).toBe(true);
  expect(PublicLedgerEventSchema.safeParse({ ...validEvent, seq: 0 }).success).toBe(false);
  expect(PublicLedgerEventSchema.safeParse({ ...validEvent, id: "" }).success).toBe(false);
  expect(
    PublicLedgerEventSchema.safeParse({ ...validEvent, created_at: "invalid-date" }).success,
  ).toBe(false);

  const validControl = {
    control: "page_end",
    next_cursor: 1,
    has_more: false,
  };
  expect(ProblemEventTailControlSchema.safeParse(validControl).success).toBe(true);
  expect(
    ProblemEventTailControlSchema.safeParse({ ...validControl, control: "other" }).success,
  ).toBe(false);
  expect(
    ProblemEventTailControlSchema.safeParse({ ...validControl, next_cursor: -1 }).success,
  ).toBe(false);

  const validTail = {
    schema: "https://a.asimposium.org/schemas/ledger.v1.json",
    problem_id: "P-4DSP",
    since: 0,
    events: [validEvent],
    next_cursor: 1,
    has_more: false,
    omitted: ["omitted reason"],
  };
  expect(ProblemEventTailResponseSchema.safeParse(validTail).success).toBe(true);
  expect(ProblemEventTailResponseSchema.safeParse({ ...validTail, schema: "wrong" }).success).toBe(
    false,
  );
  expect(ProblemEventTailResponseSchema.safeParse({ ...validTail, since: -1 }).success).toBe(false);

  expect(
    ProblemEventTailQuerySchema.safeParse({ since: "0", format: "ndjson", limit: 50 }).success,
  ).toBe(true);
  expect(ProblemEventTailQuerySchema.safeParse({ since: "-1" }).success).toBe(false);
  expect(ProblemEventTailQuerySchema.safeParse({ format: "xml" }).success).toBe(false);
  expect(ProblemEventTailQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
  expect(ProblemEventTailQuerySchema.safeParse({ limit: 201 }).success).toBe(false);
});

test("public full-page fixtures require contiguous progress and a public trust boundary", async () => {
  const valid = await fixture(new URL("../fixtures/valid/ledger-full-page.json", import.meta.url));
  expect(ProblemFullResponseSchema.safeParse(valid).success).toBe(true);
  expect(
    ProblemFullResponseSchema.safeParse(
      await fixture(new URL("../fixtures/invalid/ledger-full-page-progress.json", import.meta.url)),
    ).success,
  ).toBe(false);
  const face = ProblemFullResponseSchema.parse(valid);
  for (const change of [{ scope: "workshop" }, { untrusted: false }, { kind: "move" }]) {
    expect(
      ProblemFullResponseSchema.safeParse({
        ...face,
        items: [face.items[0], { ...face.items[1], ...change }],
      }).success,
    ).toBe(false);
  }
});
