import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type {
  ProblemFaceResponse as PackageProblemFaceResponse,
  ProblemFullResponse as PackageProblemFullResponse,
  ScreeningContracts as PackageScreeningContracts,
  ScreeningPromotionDecisionProvenance as PackageScreeningPromotionDecisionProvenance,
  ScreeningPublicAction as PackageScreeningPublicAction,
} from "@asimposium/contracts";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { z } from "zod";
import type {
  ProblemFaceResponse as GeneratedProblemFaceResponse,
  ProblemFullResponse as GeneratedProblemFullResponse,
  PublicLedgerProblemId as GeneratedPublicLedgerProblemId,
} from "../../generated/ledger.types.ts";
import type {
  ScreeningContracts as GeneratedScreeningContracts,
  ScreeningPromotionDecisionProvenance as GeneratedScreeningPromotionDecisionProvenance,
  ScreeningPublicAction as GeneratedScreeningPublicAction,
} from "../../generated/screening.types.ts";
import {
  checkGeneratedArtifacts,
  compareGeneratedArtifact,
  generatedArtifacts,
} from "../../src/artifacts.ts";
import { BatchContractsSchema } from "../../src/batch.ts";
import { type DiagnosticCode, REPRODUCE, safeDiagnostic } from "../../src/diagnostics.ts";
import { EnrollmentContractsSchema } from "../../src/enrollment.ts";
import { InboxAckRequestSchema } from "../../src/inbox.ts";
import {
  ProblemDormancyEventSchema,
  ProblemLifecycleContractsSchema,
  ProposeProblemRequestSchema,
} from "../../src/problems.ts";
import { publishedJsonSchema } from "../../src/published-schema.ts";
import {
  REQUIRED_ROW_TOTAL_EXCLUSIONS,
  S2_COST_DURABLE_PUBLICATION_RESERVED_NAMES,
  S2CostEvidenceManifestSchema,
  S2CostMeasurementReceiptSchema,
} from "../../src/s2-cost-receipt.ts";
import { ScreeningContractsSchema, ScreeningSchemaDocumentSchema } from "../../src/screening.ts";
import {
  SessionsContractsSchema,
  SynthesizeRequestSchema,
  SynthesizeResponseSchema,
} from "../../src/sessions.ts";
import { SynthesisDraftPublishResponseSchema } from "../../src/syntheses.ts";

const minimalRevision = {
  claim_id: "C-1",
  base_version: 1,
  kind: "definition",
  statement: "An even integer is divisible by two.",
};
const minimalWorkshop = { type: "claim-draft", title: "Boundary", body_md: "Private draft." };

test("emitted string schemas compile for strict standard-format consumers", () => {
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  const seen = new Set<string>();
  function visit(value: unknown) {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const node = value as Record<string, unknown>;
    if (node.type === "string") {
      const key = JSON.stringify(node);
      if (!seen.has(key)) {
        seen.add(key);
        expect(() => ajv.compile(node)).not.toThrow();
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (!["examples", "default", "const", "enum"].includes(key)) visit(child);
    }
  }
  for (const artifact of generatedArtifacts()) {
    if (artifact.relativePath.endsWith(".schema.json")) visit(JSON.parse(artifact.content));
  }
  expect(seen.size).toBeGreaterThan(0);
});

test("UTC timestamp exports and the Worker contract require RFC3339 seconds", () => {
  const document = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  const validate = ajv.compile(document.properties.dormancy_event.properties.quiet_since);
  for (const [value, accepted] of [
    ["2026-01-01T12:34:00Z", true],
    ["2026-01-01T12:34:00.123Z", true],
    ["2024-02-29T00:00:00Z", true],
    ["2026-01-01T12:34Z", false],
    ["2026-02-29T00:00:00Z", false],
    ["2026-01-01T25:00:00Z", false],
    ["2026-01-01T12:34:00+00:00", false],
  ] as const) {
    expect(ProblemDormancyEventSchema.shape.quiet_since.safeParse(value).success).toBe(accepted);
    expect(validate(value)).toBe(accepted);
  }
});

test("generated synthesis contracts distinguish private drafts from publication receipts", () => {
  const sessions = JSON.parse(
    readFileSync(new URL("../../generated/sessions.schema.json", import.meta.url), "utf8"),
  );
  const syntheses = JSON.parse(
    readFileSync(new URL("../../generated/syntheses.schema.json", import.meta.url), "utf8"),
  );
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  const request = ajv.compile(sessions.properties.synthesize_request);
  const draftResponse = ajv.compile(sessions.properties.synthesize_response);
  const publication = ajv.compile(syntheses.$defs.draft_publish_response);
  const readFixture = (name: string) =>
    JSON.parse(readFileSync(new URL(`../fixtures/valid/${name}.json`, import.meta.url), "utf8"));
  const body = readFixture("synthesize-request");
  for (const [value, expected] of [
    [body, true],
    [{ ...body, draft: true }, true],
    [{ ...body, draft: false }, false],
  ] as const) {
    expect(SynthesizeRequestSchema.safeParse(value).success).toBe(expected);
    expect(request(value)).toBe(expected);
  }
  const draft = readFixture("synthesize-response");
  const published = readFixture("synthesis-publication-response");
  expect(SynthesizeResponseSchema.safeParse(draft).success).toBe(true);
  expect(draftResponse(draft)).toBe(true);
  expect(SynthesizeResponseSchema.safeParse(published).success).toBe(false);
  expect(draftResponse(published)).toBe(false);
  expect(SynthesisDraftPublishResponseSchema.safeParse(published).success).toBe(true);
  expect(publication(published)).toBe(true);
  expect(SynthesisDraftPublishResponseSchema.safeParse(draft).success).toBe(false);
  expect(publication(draft)).toBe(false);
});

test("exported fixed tuples reject missing and surplus receipt items", () => {
  const document = JSON.parse(
    readFileSync(new URL("../../generated/s2-cost-receipt.schema.json", import.meta.url), "utf8"),
  );
  for (const [source, exported, valid] of [
    [
      S2CostMeasurementReceiptSchema.shape.known_row_total_exclusions,
      document.properties.receipt.properties.known_row_total_exclusions,
      REQUIRED_ROW_TOTAL_EXCLUSIONS,
    ],
    [
      S2CostEvidenceManifestSchema.shape.retention.shape.durable_publication_reservation.shape
        .retained_names,
      document.properties.manifest.properties.retention.properties.durable_publication_reservation
        .properties.retained_names,
      S2_COST_DURABLE_PUBLICATION_RESERVED_NAMES,
    ],
  ] as const) {
    const validate = new Ajv2020({ strict: true }).compile(exported);
    for (const [value, accepted] of [
      [[...valid], true],
      [valid.slice(0, -1), false],
      [[...valid, "unexpected"], false],
    ] as const) {
      expect(source.safeParse(value).success).toBe(accepted);
      expect(validate(value)).toBe(accepted);
    }
  }
});

const defaultedRequests = [
  {
    root: "workshop_push_request",
    input: minimalWorkshop,
    defaults: { relates_to: [] },
    malformed: { relates_to: null },
  },
  {
    root: "workshop_push_request",
    input: { ...minimalWorkshop, revision: minimalRevision },
    defaults: { relates_to: [], revision: { ...minimalRevision, depends_on: [] } },
    malformed: { revision: { ...minimalRevision, depends_on: [42] } },
  },
  {
    root: "workshop_create_request",
    input: minimalWorkshop,
    defaults: { relates_to: [] },
    malformed: { workshop_id: "W-abcdefghijklmnopqrstuvwxyz", base_version: 1 },
  },
  {
    root: "workshop_revise_request",
    input: {
      workshop_id: "W-abcdefghijklmnopqrstuvwxyz",
      base_version: 1,
      revision: minimalRevision,
    },
    defaults: { revision: { ...minimalRevision, depends_on: [] } },
    malformed: { base_version: 0 },
  },
  {
    root: "promote_request",
    input: {
      workshop_id: "W-abcdefghijklmnopqrstuvwxyz",
      kind: "definition",
      statement: "An even integer is divisible by two.",
      scientific_provenance: {
        method: { category: "deductive", procedure: "Use the definition." },
      },
    },
    defaults: {
      relates_to: [],
      depends_on: [],
      scientific_provenance: {
        model_family_self_declared: null,
        method: { category: "deductive", procedure: "Use the definition.", evidence: [] },
      },
    },
    malformed: { depends_on: "C-1" },
  },
  {
    root: "workshop_push_request",
    input: {
      type: "scratch",
      title: "Stored route",
      body_md: "Private notes.",
      publication: {
        object_kind: "hypothesis",
        payload: {
          route: "Check finite cases.",
          mechanism: "Enumerate the boundary.",
          falsifier: "A boundary case violates the invariant.",
          origin: "proposed",
          body_md: "Public route description.",
        },
      },
    },
    defaults: {
      relates_to: [],
      publication: {
        object_kind: "hypothesis",
        payload: {
          route: "Check finite cases.",
          mechanism: "Enumerate the boundary.",
          falsifier: "A boundary case violates the invariant.",
          origin: "proposed",
          body_md: "Public route description.",
          discriminating_predictions: [],
        },
      },
    },
    malformed: { publication: { object_kind: "hypothesis", payload: { body_md: "Only prose" } } },
  },
  {
    root: "session_close_request",
    input: { handback: "C-1 needs an independent review." },
    defaults: { promote: [], keep: [], discard: [] },
    malformed: { keep: ["not-a-workshop-id"] },
  },
  {
    root: "review_request",
    input: {
      target_claim_id: "C-1",
      target_version: 1,
      verdict: "inform",
      basis: "Checked the definition.",
      body_md: "The definition matches the source.",
      scientific_provenance: {},
    },
    defaults: { rubric: [], scientific_provenance: { model_family_self_declared: null } },
    malformed: { rubric: [false] },
  },
  {
    root: "review_submission",
    input: {
      target_claim_id: "C-1",
      target_version: 1,
      verdict: "inform",
      basis: "Checked the definition.",
      body_md: "The definition matches the source.",
      scientific_provenance: {},
    },
    defaults: { rubric: [], scientific_provenance: { model_family_self_declared: null } },
    malformed: { rubric: [false] },
  },
  {
    root: "review_submission",
    input: { workshop_id: "W-abcdefghijklmnopqrstuvwxyz", expected_workshop_version: 1 },
    defaults: {},
    malformed: { verdict: "confirm" },
  },
  {
    root: "hypothesis_request",
    input: {
      route: "Check finite boundary cases.",
      mechanism: "Enumerate small integers.",
      falsifier: "A boundary violates the proposed invariant.",
      origin: "proposed",
      body_md: "First check the first ten integers.",
    },
    defaults: { discriminating_predictions: [] },
    malformed: { discriminating_predictions: [null] },
  },
  {
    root: "revise_request",
    input: minimalRevision,
    defaults: { depends_on: [] },
    malformed: { depends_on: [""] },
  },
] satisfies {
  root: keyof typeof SessionsContractsSchema.shape;
  input: object;
  defaults: object;
  malformed: object;
}[];

function generatedValidator(kind: string, root: string) {
  const artifact = generatedArtifacts().find(
    (candidate) => candidate.relativePath === `generated/${kind}.schema.json`,
  );
  if (artifact === undefined) throw new Error(`Missing generated ${kind} schema`);
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addSchema(JSON.parse(artifact.content), kind);
  return ajv.compile({ $ref: `${kind}#/properties/${root}` });
}

test("generated Honors schema preserves exact claim snapshot requirements", () => {
  const validate = generatedValidator("discovery", "honors");
  for (const [kind, expected] of [
    ["valid", true],
    ["invalid", false],
  ] as const) {
    const item = JSON.parse(
      readFileSync(
        new URL(`../fixtures/${kind}/discovery-honors-item.json`, import.meta.url),
        "utf8",
      ),
    );
    expect(validate({ results: [item], cursor: 100, omitted: [] })).toBe(expected);
  }
});

test("generated Honors schema keeps closing synthesis notices on problem results only", () => {
  const validate = generatedValidator("discovery", "honors");
  for (const [kind, expected] of [
    ["valid", true],
    ["invalid", false],
  ] as const) {
    const item = JSON.parse(
      readFileSync(
        new URL(
          `../fixtures/${kind}/discovery-problem-honors-screening-notice.json`,
          import.meta.url,
        ),
        "utf8",
      ),
    );
    expect(validate({ results: [item], cursor: 100, omitted: [] })).toBe(expected);
  }
});

for (const [index, example] of defaultedRequests.entries()) {
  test(`request defaults: sessions ${example.root} case ${index} matches raw Worker input`, () => {
    const schema = SessionsContractsSchema.shape[example.root];
    const validate = generatedValidator("sessions", example.root);
    const normalized: unknown = schema.parse(example.input);
    expect(normalized).toEqual({ ...example.input, ...example.defaults });
    const original = JSON.stringify(example.input);
    expect(validate(example.input), JSON.stringify(validate.errors)).toBe(true);
    expect(JSON.stringify(example.input)).toBe(original); // Ajv must not manufacture defaults.
    expect(validate(normalized), JSON.stringify(validate.errors)).toBe(true);
    for (const invalid of [
      { ...example.input, ...example.malformed },
      { ...example.input, disposition: "proved" },
    ]) {
      expect(schema.safeParse(invalid).success).toBe(false);
      expect(validate(invalid)).toBe(false);
    }
  });
}

const gapClose = { gap_id: "G-1", outcome: "closed-by", closed_by: "C-1@2" };
const relation = { kind: "implies", source_claim_id: "C-1", source_version: 1, target: "C-2@1" };
const relationDispute = { ...relation, reason: "The converse fails for n = 4." };
const citation = { title: "On sums of squares", retrieved_at: "2026-12-24" };
const deadEndDraft = JSON.parse(
  readFileSync(
    new URL("../fixtures/valid/workshop-dead-end-publication.json", import.meta.url),
    "utf8",
  ),
);
const locators = {
  doi: ["10.1000/182", "https://doi.org/10.1000/182", "HTTP://DX.DOI.ORG/10.1000/182"],
  arxiv: ["2301.00001v2", "arXiv:math.NT/0301001", "https://arxiv.org/abs/2301.00001"],
  isbn: ["978-0-306-40615-7", "0-306-40615-x", "9780306406157"],
  url: ["https://example.org/a", " HTTP://example.org "],
  manual: ["Box 4, folder 2"],
};

/** Rules that a parser holds in a refinement or behind a trim. The published schema has to
 * state each of them too: an agent, or `asimp validate`, knows only that schema. */
const refinedRequests: Record<string, { valid: object[]; invalid: object[] }> = {
  gap_transition_request: {
    valid: [gapClose, { gap_id: "G-1", outcome: "withdrawn" }],
    invalid: [
      { gap_id: "G-1", outcome: "closed-by" },
      { ...gapClose, outcome: "withdrawn" },
    ],
  },
  relation_file_request: {
    valid: [relation, { ...relation, kind: "addresses-gap", target: "G-1" }],
    invalid: [
      { ...relation, kind: "addresses-gap" },
      { ...relation, target: "G-1" },
    ],
  },
  relation_dispute_request: {
    valid: [relationDispute, { ...relationDispute, kind: "addresses-gap", target: "G-1" }],
    invalid: [
      { ...relationDispute, kind: "addresses-gap" },
      { ...relationDispute, target: "G-1" },
      { ...relationDispute, reason: " \n" },
    ],
  },
  record_citation_request: {
    valid: [
      ...Object.entries(locators).flatMap(([locator_kind, texts]) =>
        texts.map((locator) => ({ ...citation, locator_kind, locator })),
      ),
      { title: "On sums of squares", locator_kind: "model_memory" },
      { title: "On sums of squares", locator_kind: "model_memory", locator: " " },
    ],
    invalid: [
      ...Object.keys(locators).flatMap((locator_kind) => [
        { ...citation, locator_kind },
        { ...citation, locator_kind, locator: null },
        { ...citation, locator_kind, locator: " " },
        ...(locator_kind === "manual" ? [] : [{ ...citation, locator_kind, locator: "somewhere" }]),
      ]),
      { title: "On sums of squares", locator_kind: "manual", locator: "Box 4" },
      { ...citation, locator_kind: "manual", locator: "Box 4", retrieved_at: " " },
      { ...citation, locator_kind: "url", locator: "ftp://example.org/a" },
      { ...citation, locator_kind: "url", locator: "https\n://example.org/a" },
      { ...citation, locator_kind: "url", locator: "https://example.org/a\r\nb" },
      { ...citation, locator_kind: "url", locator: "https://example.org/a\tb" },
      { ...citation, locator_kind: "isbn", locator: "978-0-306-40615" },
      { ...citation, locator_kind: "model_memory" },
      { title: "On sums of squares", locator_kind: "model_memory", locator: "10.1000/182" },
      {
        title: "On sums of squares",
        locator_kind: "model_memory",
        source_provenance: "retrieved",
      },
      { ...citation, title: "\t", locator_kind: "manual", locator: "Box 4" },
    ],
  },
  direct_claim_request: {
    valid: [{ kind: "definition", statement: " x " }],
    invalid: [{ kind: "definition", statement: " \n\t" }],
  },
  // These texts have a pattern of their own beside the minimum.
  session_open_request: {
    valid: [
      { problem_id: "P-4DSP", intent: "explore", declared: { model: "m", harness: " codex " } },
    ],
    invalid: [
      { problem_id: "P-4DSP", intent: "explore", declared: { model: "m", harness: "\u00a0" } },
      { problem_id: "P-4DSP", intent: "explore", declared: { model: " ", harness: "codex" } },
    ],
  },
};

for (const [root, { valid, invalid }] of Object.entries(refinedRequests)) {
  test(`published rules: sessions ${root} answers like the parser`, () => {
    const schema =
      SessionsContractsSchema.shape[root as keyof typeof SessionsContractsSchema.shape];
    const validate = generatedValidator("sessions", root);
    for (const [bodies, expected] of [
      [valid, true],
      [invalid, false],
    ] as const) {
      for (const body of bodies) {
        const text = JSON.stringify(body);
        expect(schema.safeParse(body).success, `parser: ${text}`).toBe(expected);
        expect(validate(body), `published schema: ${text}`).toBe(expected);
      }
    }
  });
}

test("published rules: every text of a request takes blanks exactly where its parser does", () => {
  const ajv = new Ajv2020({ strict: false });
  addFormats(ajv);
  const different: string[] = [];
  let compared = 0;
  const compare = (schema: z.ZodType, published: Record<string, any>, place: string): void => {
    const { def } = schema._zod as unknown as { def: Record<string, any> };
    if (["optional", "default", "prefault", "readonly"].includes(def.type)) {
      compare(def.innerType, published, place);
    } else if (def.type === "object") {
      for (const [name, field] of Object.entries(def.shape as Record<string, z.ZodType>))
        compare(field, published.properties[name], `${place}.${name}`);
    } else if (def.type === "array") {
      compare(def.element, published.items, `${place}[]`);
    } else if (["string", "nullable"].includes(def.type)) {
      compared += 1;
      const validate = ajv.compile(published);
      for (const text of [" ", " \n\u00a0\ufeff", " ".repeat(40)]) {
        if (validate(text) !== schema.safeParse(text).success) different.push(place);
      }
    }
  };
  for (const [kind, contracts] of [
    ["enrollment", EnrollmentContractsSchema],
    ["problems", ProblemLifecycleContractsSchema],
    ["sessions", SessionsContractsSchema],
  ] as const) {
    const artifact = generatedArtifacts().find(
      ({ relativePath }) => relativePath === `generated/${kind}.schema.json`,
    );
    const { properties } = JSON.parse(artifact?.content ?? "");
    for (const [name, schema] of Object.entries(contracts.shape)) {
      if (name.endsWith("_request")) compare(schema, properties[name], `${kind} ${name}`);
    }
  }
  expect([...new Set(different)]).toEqual([]);
  expect(compared).toBeGreaterThan(200);
});

test("published rules: an acknowledgement names what it acknowledges", () => {
  const inbox = generatedArtifacts().find(
    ({ relativePath }) => relativePath === "generated/inbox.schema.json",
  );
  const validate = new Ajv2020({ strict: true }).compile(
    JSON.parse(inbox?.content ?? "").properties.ack_request,
  );
  for (const [body, expected] of [
    [{ notice_ids: ["n-1"] }, true],
    [{ until_seq: 4 }, true],
    [{}, false],
  ] as const) {
    expect(InboxAckRequestSchema.safeParse(body).success).toBe(expected);
    expect(validate(body)).toBe(expected);
  }
});

test("published rules: a saved publication sits in a draft of its own type", () => {
  const validate = generatedValidator("sessions", "workshop_create_request");
  expect(validate(deadEndDraft), JSON.stringify(validate.errors)).toBe(true);
  expect(validate({ ...deadEndDraft, type: "scratch" })).toBe(false);
  const { ledger_intent: _intent, ...draft } = deadEndDraft;
  const claim = { ...draft, publication: { kind: "definition", statement: "A leaf is a node." } };
  expect(validate({ ...claim, type: "claim-draft" })).toBe(true);
  expect(validate({ ...claim, type: "note" })).toBe(false);
});

test("request defaults: nested batch parents are optional only in the request", () => {
  const input = { members: [{ tempId: "tmp:first" }] };
  const schema = BatchContractsSchema.shape.plan_request;
  const normalized = schema.parse(input);
  expect(normalized).toEqual({ members: [{ tempId: "tmp:first", causedBy: [] }] });
  const validate = generatedValidator("batch", "plan_request");
  expect(validate(input), JSON.stringify(validate.errors)).toBe(true);
  expect(input).toEqual({ members: [{ tempId: "tmp:first" }] });
  expect(validate(normalized)).toBe(true);
  for (const invalid of [
    { members: [{ tempId: "tmp:first", causedBy: null }] },
    { members: [{ tempId: "tmp:first", causedBy: ["not-a-temp-id"] }] },
    { members: [{ tempId: "tmp:first", extra: true }] },
  ]) {
    expect(schema.safeParse(invalid).success).toBe(false);
    expect(validate(invalid)).toBe(false);
  }
  const member = generatedValidator("batch", "member");
  expect(member(input.members[0])).toBe(false);
  expect(member(normalized.members[0])).toBe(true);
});

test("request defaults: response and normalized-record branches retain exact output schemas", () => {
  for (const [kind, schema] of [
    ["sessions", SessionsContractsSchema],
    ["batch", BatchContractsSchema],
  ] as const) {
    const artifact = generatedArtifacts().find(
      (candidate) => candidate.relativePath === `generated/${kind}.schema.json`,
    );
    if (artifact === undefined) throw new Error(`Missing generated ${kind} schema`);
    const generated = JSON.parse(artifact.content);
    const output = publishedJsonSchema(schema);
    expect(generated.required).toEqual(output.required);
    expect(generated.additionalProperties).toBe(false);
    for (const [name, property] of Object.entries(output.properties ?? {})) {
      if (name.endsWith("_request") || name.endsWith("_query") || name.endsWith("_submission"))
        continue;
      expect(JSON.stringify(generated.properties[name]), `${kind}.${name}`).toBe(
        JSON.stringify(property),
      );
    }
  }
  const normalizedDraft = {
    ...minimalWorkshop,
    workshop_id: "W-abcdefghijklmnopqrstuvwxyz",
    relates_to: [],
    workshop_seq: 1,
    created_at: "2026-09-08T00:00:00Z",
    revision: { ...minimalRevision, depends_on: [] },
    version: 1,
    current_version: 1,
    state: "open" as const,
  };
  const view = {
    schema: "https://a.asimposium.org/schemas/sessions.v1.json",
    problem_id: "P-4DSP",
    fellow_id: "fellow-test",
    objects: [normalizedDraft],
    has_more: false,
    next_cursor: null,
  };
  const validate = generatedValidator("sessions", "sponsor_workshop_view");
  expect(validate(view), JSON.stringify(validate.errors)).toBe(true);
  expect(validate({ ...view, objects: [{ ...normalizedDraft, revision: minimalRevision }] })).toBe(
    false,
  );
  const packWithoutOmitted = {
    schema: "asimposium.pack.v1",
    face: "json",
    kind: "pack",
    session: "S-abcdefghijklmnopqrstuvwxyz",
    problem: "P-4DSP",
    profile: "working",
    cursor: 0,
    fingerprint: "fnv1a64:0000000000000000",
    title: "Working context",
    preamble: "Public context follows.",
    items: [],
    next_actions: [],
    degraded: [],
    budget_tokens: 800,
    tokens_estimate: 1,
  };
  const pack = generatedValidator("sessions", "pack_response");
  expect(pack(packWithoutOmitted)).toBe(false);
  expect(SessionsContractsSchema.shape.pack_response.safeParse(packWithoutOmitted).success).toBe(
    false,
  );
  expect(pack({ ...packWithoutOmitted, omitted: [] })).toBe(true);
  expect(
    SessionsContractsSchema.shape.pack_response.safeParse({ ...packWithoutOmitted, omitted: [] })
      .success,
  ).toBe(true);
});

const GENERATED_SCREENING_SCHEMA = new URL(
  "../../generated/screening.schema.json",
  import.meta.url,
);
const VALID_PUBLIC_ACTION = new URL(
  "../fixtures/valid/screening-public-action.json",
  import.meta.url,
);
const VALID_OPERATOR_RECEIPT = new URL(
  "../fixtures/valid/screening-operator-receipt.json",
  import.meta.url,
);
const INVALID_PUBLIC_ACTION_PRIVATE_DETAIL = new URL(
  "../fixtures/invalid/screening-public-action-private-detail.json",
  import.meta.url,
);
const INVALID_OPERATOR_RECEIPT_PRIVATE_DETAIL = new URL(
  "../fixtures/invalid/screening-operator-receipt-private-detail.json",
  import.meta.url,
);
const VALID_PROMOTION_HOLD = new URL(
  "../fixtures/valid/screening-promotion-hold.json",
  import.meta.url,
);
const VALID_PROMOTION_DENIED = new URL(
  "../fixtures/valid/screening-promotion-denied.json",
  import.meta.url,
);
const INVALID_PROMOTION_HOLD_PRIVATE_DETAIL = new URL(
  "../fixtures/invalid/screening-promotion-hold-private-detail.json",
  import.meta.url,
);
const INVALID_PROMOTION_DENIED_BENIGN = new URL(
  "../fixtures/invalid/screening-promotion-denied-benign.json",
  import.meta.url,
);

function failureDiagnostic(suite: string, startedAt: number, code: DiagnosticCode): string {
  return safeDiagnostic({
    suite,
    status: code.includes("STALE") ? "stale" : "invalid",
    startedAt,
    code,
    reproduce: REPRODUCE.contract,
  });
}

test("committed JSON Schema and TypeScript outputs have no drift", async () => {
  const startedAt = performance.now();
  const drifts = await checkGeneratedArtifacts();

  if (drifts.length > 0) {
    const [firstDrift] = drifts;
    if (firstDrift === undefined) {
      throw new Error(failureDiagnostic("artifacts.drift", startedAt, "NO_ARTIFACT"));
    }
    throw new Error(failureDiagnostic("artifacts.drift", startedAt, firstDrift.code));
  }

  expect(drifts).toEqual([]);
});

test("planted stale generated content fails the drift comparison", () => {
  const startedAt = performance.now();
  const [artifact] = generatedArtifacts();

  if (artifact === undefined) {
    throw new Error(failureDiagnostic("artifacts.stale-negative", startedAt, "NO_ARTIFACT"));
  }

  const drift = compareGeneratedArtifact(artifact, `${artifact.content}// stale\n`);
  if (drift === undefined) {
    throw new Error(
      failureDiagnostic("artifacts.stale-negative", startedAt, "STALE_ARTIFACT_ACCEPTED"),
    );
  }

  expect(drift).toEqual({
    code: "GENERATED_ARTIFACT_STALE",
    artifact: artifact.relativePath,
  });
});

test("planted stale enrollment schema is rejected by the artifact manifest", () => {
  const startedAt = performance.now();
  const artifact = generatedArtifacts().find(
    (candidate) => candidate.relativePath === "generated/enrollment.schema.json",
  );

  if (artifact === undefined) {
    throw new Error(failureDiagnostic("artifacts.enrollment-missing", startedAt, "NO_ARTIFACT"));
  }

  const drift = compareGeneratedArtifact(
    artifact,
    `${artifact.content}// stale enrollment schema\n`,
  );
  if (drift === undefined) {
    throw new Error(
      failureDiagnostic(
        "artifacts.enrollment-stale-negative",
        startedAt,
        "STALE_ARTIFACT_ACCEPTED",
      ),
    );
  }

  expect(drift).toEqual({
    code: "GENERATED_ARTIFACT_STALE",
    artifact: "generated/enrollment.schema.json",
  });
});

test("the generated enrollment TypeScript face exports the exact public contract roster", () => {
  const artifact = generatedArtifacts().find(
    (candidate) => candidate.relativePath === "generated/enrollment.types.ts",
  );
  expect(artifact).toBeDefined();
  const typeNames = [
    "DeviceCodeStartRequest",
    "DeviceCodeStartResponse",
    "DeviceLookupRequest",
    "DeviceLookupResponse",
    "EnrollmentFlowPollRequest",
    "EnrollmentApprovalCard",
    "EnrollmentCapsuleProjection",
    "EnrollmentClaimResponse",
    "EnrollmentFlowHandle",
    "EnrollmentGrantReduction",
    "EnrollmentId",
    "EnrollmentLinkState",
    "EnrollmentHelloResponse",
    "EnrollmentSecret",
    "EnrollmentNextAction",
    "FellowCredentialProfile",
    "FellowRebindCapsule",
    "FellowRebindClaimRequest",
    "FellowRegistrationRequest",
    "FellowId",
    "FellowCredentialId",
    "FellowLifecycleEventId",
    "FellowLifecycleStatus",
    "FellowToken",
    "HelloAssignment",
    "HelloDegradedRead",
    "HelloOpenSession",
    "HelloInboxSummary",
    "HelloUnreadReview",
    "MintEnrollmentRequest",
    "MintEnrollmentResponse",
    "OperatorFellowCapAuditCursor",
    "OperatorFellowCapAuditCursorKey",
    "OperatorFellowCapAuditEvent",
    "OperatorFellowCapAuditEventId",
    "OperatorFellowCapAuditPageResponse",
    "OperatorFellowCapOverrideRequest",
    "OperatorFellowCapOverrideResponse",
    "OperatorFellowCapSignerKid",
    "OperatorFellowCapStateResponse",
    "ProtocolAckRequest",
    "ProtocolAckResponse",
    "RateLimitBudget",
    "RebindId",
    "RequestedScope",
    "SponsorBootstrapRequest",
    "SponsorBootstrapResponse",
    "SponsorIdentityContinuityResponse",
    "SponsorCredentialSummary",
    "SponsorEnrollmentDecision",
    "SponsorEnrollmentDecisionCommand",
    "SponsorEnrollmentDecisionResponse",
    "SponsorCredentialRevokeRequest",
    "SponsorCredentialRevokeResponse",
    "SponsorFellowLifecycleRequest",
    "SponsorFellowLifecycleResponse",
    "SponsorFellowLifecycleTarget",
    "SponsorFellowCursor",
    "SponsorFellowCursorKey",
    "SponsorFellowListResponse",
    "SponsorFellowSummary",
    "SponsorPanicRequest",
    "SponsorPanicResponse",
    "SponsorProposalListResponse",
    "SponsorLinkCancelRequest",
    "SponsorLinkCancelResponse",
    "SponsorUnusedLink",
    "SponsorUnusedLinksResponse",
  ] as const;
  expect(artifact?.content).toBe(
    [
      "// Generated from src/enrollment.ts by `bun run generate`. Do not edit.",
      `export type { ${typeNames.join(", ")} } from "../src/enrollment.ts";`,
      "",
    ].join("\n"),
  );
});

test("the generated ledger TypeScript face exports the complete mounted-face roster", () => {
  const artifact = generatedArtifacts().find(
    (candidate) => candidate.relativePath === "generated/ledger.types.ts",
  );
  expect(artifact?.content).toBe(
    [
      "// Generated from src/ledger.ts by `bun run generate`. Do not edit.",
      'export type { ClaimCitationCsl, ClaimDependencyPin, ClaimFaceResponse, ExportCheckpointBundle, HypothesisEvidenceItemResponse, ProblemFaceResponse, ProblemFullResponse, ProblemIndexEntry, ProblemsIndexResponse, PublicLedgerProblemId } from "../src/ledger.ts";',
      "",
    ].join("\n"),
  );

  const generatedFace = {} as GeneratedProblemFaceResponse;
  const packageFace: PackageProblemFaceResponse = generatedFace;
  expect(packageFace).toBe(generatedFace);
  const generatedFull = {} as GeneratedProblemFullResponse;
  const packageFull: PackageProblemFullResponse = generatedFull;
  expect(packageFull).toBe(generatedFull);
  const publicId = "P-4DSP" as GeneratedPublicLedgerProblemId;
  expect(publicId).toBe("P-4DSP");
});

/**
 * The one name the curated public face deliberately withholds.
 *
 * `ParsedStoaJoinUrl` is the return shape of the internal `parseStoaJoinUrl`
 * helper, not a wire contract, so it is excluded by decision rather than by
 * oversight. It is named here so that decision is reviewable: the assertion
 * below refuses a silent subtraction, so if the name is ever renamed or
 * removed this list stops matching and the exclusion must be re-justified.
 */
const ENROLLMENT_FACE_EXCLUSIONS: readonly string[] = ["ParsedStoaJoinUrl"];

test("the generated enrollment face is complete against independently derived source exports", async () => {
  // The two sides are derived INDEPENDENTLY, which is the whole point: the
  // source side is parsed out of src/enrollment.ts, the roster side out of the
  // generator's own emitted re-export line. Neither is a hand-copied list, so
  // neither can be satisfied by editing the other — the failure mode the
  // existing roster test above cannot detect, because it compares one hand-copy
  // against output derived from a second hand-copy.
  const source = await Bun.file(new URL("../../src/enrollment.ts", import.meta.url)).text();
  const declared = [...source.matchAll(/^export (?:type|interface) (\w+)/gm)].map((match) => {
    // Same noUncheckedIndexedAccess discipline the fixture inventory uses: a
    // capture that did not capture is a broken derivation, not a name.
    const name = match[1];
    if (name === undefined) throw new Error("enrollment export match captured no name");
    return name;
  });
  // A regex that silently matched nothing would make every assertion below
  // vacuously true, so the derived side must be non-empty before it is used.
  expect(declared.length).toBeGreaterThan(0);

  const excluded = new Set(ENROLLMENT_FACE_EXCLUSIONS);
  // Every declared exclusion must actually be present in source. Without this a
  // renamed or deleted exclusion would be subtracted from nothing and the face
  // would silently lose a type with the census still green.
  for (const name of ENROLLMENT_FACE_EXCLUSIONS) {
    expect(declared, name).toContain(name);
  }
  const expectedFace = declared.filter((name) => !excluded.has(name)).sort();

  const artifact = generatedArtifacts().find(
    (candidate) => candidate.relativePath === "generated/enrollment.types.ts",
  );
  expect(artifact).toBeDefined();
  const reExport = /^export type \{ (.+) \} from "\.\.\/src\/enrollment\.ts";$/m.exec(
    artifact?.content ?? "",
  );
  if (reExport === null) throw new Error("generated enrollment face has no re-export line");
  const emittedNames = reExport[1];
  if (emittedNames === undefined) {
    throw new Error("generated enrollment face re-export line captured no names");
  }
  const emittedFace = emittedNames.split(", ").sort();

  // Set equality in BOTH directions, with the offending names in the message: a
  // one-way subset check is exactly how a face can go stale while staying green.
  expect(emittedFace).toEqual(expectedFace);
});

async function jsonFixture(url: URL): Promise<unknown> {
  try {
    return JSON.parse(await Bun.file(url).text()) as unknown;
  } catch {
    throw new Error("screening generated artifact or fixture is not valid JSON");
  }
}

function combined(publicAction: unknown, operatorReceipt: unknown): Record<string, unknown> {
  return { public_action: publicAction, operator_receipt: operatorReceipt };
}

function publicAction(
  category: string,
  action: string,
  decisionPath: string,
): Record<string, string> {
  return {
    category,
    action,
    notice:
      action === "published-with-warning"
        ? decisionPath === "benign-outage-degraded"
          ? "screening-degraded"
          : "screening-warning"
        : "none",
  };
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function packageToGenerated(value: PackageScreeningContracts): GeneratedScreeningContracts {
  return value;
}

function generatedToPackage(value: GeneratedScreeningContracts): PackageScreeningContracts {
  return value;
}

function packageActionToGenerated(
  value: PackageScreeningPublicAction,
): GeneratedScreeningPublicAction {
  return value;
}

function generatedActionToPackage(
  value: GeneratedScreeningPublicAction,
): PackageScreeningPublicAction {
  return value;
}

function packageReceiptToGenerated(
  value: PackageScreeningPromotionDecisionProvenance,
): GeneratedScreeningPromotionDecisionProvenance {
  return value;
}

function generatedReceiptToPackage(
  value: GeneratedScreeningPromotionDecisionProvenance,
): PackageScreeningPromotionDecisionProvenance {
  return value;
}

test("generated Draft 2020-12 schema accepts only the screening tuple closure", async () => {
  const validPublicAction = await jsonFixture(VALID_PUBLIC_ACTION);
  const operatorReceipt = await jsonFixture(VALID_OPERATOR_RECEIPT);
  const privatePublicAction = await jsonFixture(INVALID_PUBLIC_ACTION_PRIVATE_DETAIL);
  const privateReceipt = await jsonFixture(INVALID_OPERATOR_RECEIPT_PRIVATE_DETAIL);
  const validPromotionHold = await jsonFixture(VALID_PROMOTION_HOLD);
  const validPromotionDenied = await jsonFixture(VALID_PROMOTION_DENIED);
  const privatePromotionHold = await jsonFixture(INVALID_PROMOTION_HOLD_PRIVATE_DETAIL);
  const benignPromotionDenied = await jsonFixture(INVALID_PROMOTION_DENIED_BENIGN);
  const schema = await jsonFixture(GENERATED_SCREENING_SCHEMA);
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  const validator = ajv.compile(schema as object);
  for (const [directory, name, expected] of [
    ["valid", "screening-publication-provenance.json", true],
    ["valid", "screening-publication-warning-provenance.json", true],
    ["invalid", "screening-publication-warning-without-notice.json", false],
    ["invalid", "offscope.json", false],
    ["valid", "screening-publication-context-provenance.json", true],
    ["valid", "screening-initial-publication-provenance.json", true],
    ["invalid", "screening-publication-provenance-private-detail.json", false],
    ["invalid", "screening-publication-context-provenance-private-body.json", false],
    ["invalid", "screening-initial-publication-provenance-public-head.json", false],
    ["invalid", "screening-publication-context-provenance-prefix-overflow.json", false],
    ["invalid", "screening-promotion-denied-case.json", false],
    ["valid", "screening-promotion-reviewer-hold.json", true],
    ["invalid", "screening-promotion-reviewer-hold-names-category.json", false],
    ["valid", "screening-promotion-reviewer-rejection.json", true],
    ["invalid", "screening-promotion-reviewer-rejection-names-category.json", false],
    ["invalid", "screening-promotion-hold-without-case.json", false],
    ["invalid", "screening-promotion-denied-without-case.json", false],
  ] as const) {
    const candidate = await jsonFixture(
      new URL(`../fixtures/${directory}/${name}`, import.meta.url),
    );
    expect(ScreeningSchemaDocumentSchema.safeParse(candidate).success, name).toBe(expected);
    expect(validator(candidate), name).toBe(expected);
  }
  const offScopePublication = {
    ...((await jsonFixture(
      new URL("../fixtures/valid/screening-publication-warning-provenance.json", import.meta.url),
    )) as Record<string, unknown>),
    public_action: await jsonFixture(
      new URL("../fixtures/valid/screening-off-scope-public-action.json", import.meta.url),
    ),
  };
  expect(ScreeningSchemaDocumentSchema.safeParse(offScopePublication).success).toBe(true);
  expect(validator(offScopePublication)).toBe(true);
  const valid = combined(validPublicAction, operatorReceipt);
  const zodValid = ScreeningContractsSchema.safeParse(valid);

  expect(zodValid.success).toBe(true);
  if (!zodValid.success) return;
  expect(validator(valid)).toBe(true);
  expect(generatedToPackage(packageToGenerated(zodValid.data))).toEqual(zodValid.data);
  expect(generatedActionToPackage(packageActionToGenerated(zodValid.data.public_action))).toEqual(
    zodValid.data.public_action,
  );
  expect(
    generatedReceiptToPackage(packageReceiptToGenerated(zodValid.data.operator_receipt)),
  ).toEqual(zodValid.data.operator_receipt);

  for (const [label, response] of [
    ["promotion hold", validPromotionHold],
    ["promotion denial", validPromotionDenied],
  ] as const) {
    expect(ScreeningSchemaDocumentSchema.safeParse(response).success, label).toBe(true);
    expect(validator(response), label).toBe(true);
  }
  for (const [label, response] of [
    ["promotion hold with private detail", privatePromotionHold],
    ["promotion denial with benign category", benignPromotionDenied],
  ] as const) {
    expect(ScreeningSchemaDocumentSchema.safeParse(response).success, label).toBe(false);
    expect(validator(response), label).toBe(false);
  }

  const base = asRecord(operatorReceipt, "valid screening operator receipt");
  const timeout = {
    ...base,
    outcome: "quarantine",
    public_action: publicAction(
      "provider-unavailable",
      "quarantined",
      "provider-timeout-fail-closed",
    ),
    provider_status: "timeout",
    decision_path: "provider-timeout-fail-closed",
    reviewer_state: "pending-operator-review",
  };
  const providerError = {
    ...timeout,
    provider_status: "error",
    decision_path: "provider-error-fail-closed",
  };
  const warning = {
    ...base,
    outcome: "allow-with-warning",
    public_action: publicAction("injection", "published-with-warning", "provider"),
    provider_status: "ok",
    decision_path: "provider",
    reviewer_state: "not-required",
  };
  const directWarning = {
    ...warning,
    decision_path: "direct-content-warning",
  };
  const outageTimeoutWarning = {
    ...warning,
    public_action: publicAction(
      "provider-unavailable",
      "published-with-warning",
      "benign-outage-degraded",
    ),
    provider_status: "timeout",
    decision_path: "benign-outage-degraded",
  };
  const outageErrorWarning = {
    ...outageTimeoutWarning,
    provider_status: "error",
  };
  const directHold = {
    ...base,
    outcome: "quarantine",
    public_action: publicAction("dual-use-boundary", "quarantined", "direct-content-hold"),
    provider_status: "ok",
    decision_path: "direct-content-hold",
    reviewer_state: "pending-operator-review",
  };
  const directReject = {
    ...base,
    outcome: "reject",
    public_action: publicAction("injection", "rejected", "direct-content-reject"),
    provider_status: "ok",
    decision_path: "direct-content-reject",
    reviewer_state: "not-required",
  };

  for (const [label, receipt] of [
    ["provider warning", warning],
    ["direct warning", directWarning],
    ["benign outage timeout warning", outageTimeoutWarning],
    ["benign outage error warning", outageErrorWarning],
    ["direct hold", directHold],
    ["direct reject", directReject],
    ["timeout fail-closed", timeout],
    ["error fail-closed", providerError],
  ] as const) {
    const candidate = combined(receipt.public_action, receipt);
    expect(ScreeningContractsSchema.safeParse(candidate).success, label).toBe(true);
    expect(validator(candidate), label).toBe(true);
  }

  const negatives = [
    ["private public fields", combined(privatePublicAction, operatorReceipt)],
    ["private receipt fields", combined(validPublicAction, privateReceipt)],
    [
      "public face plus another receipt path",
      combined(publicAction("injection", "rejected", "provider"), operatorReceipt),
    ],
    [
      "public face plus a receipt with a different coarse category",
      combined(publicAction("injection", "quarantined", "provider-timeout-fail-closed"), timeout),
    ],
    [
      "warning with benign context",
      combined(publicAction("benign-context", "published-with-warning", "provider"), {
        ...warning,
        public_action: publicAction("benign-context", "published-with-warning", "provider"),
      }),
    ],
    [
      "warning with provider-unavailable",
      combined(publicAction("provider-unavailable", "published-with-warning", "provider"), {
        ...warning,
        public_action: publicAction("provider-unavailable", "published-with-warning", "provider"),
      }),
    ],
    [
      "warning with a hold path",
      combined(warning.public_action, {
        ...warning,
        decision_path: "provider-contextual-hold",
      }),
    ],
    [
      "warning pending review",
      combined(warning.public_action, { ...warning, reviewer_state: "pending-operator-review" }),
    ],
    [
      "warning with a plain publication action",
      combined(publicAction("injection", "published", "provider"), {
        ...warning,
        public_action: publicAction("injection", "published", "provider"),
      }),
    ],
    [
      "warning with a mismatched public category",
      combined(publicAction("dual-use-boundary", "published-with-warning", "provider"), warning),
    ],
    [
      "ok plus provider-unavailable",
      combined(
        publicAction("provider-unavailable", "quarantined", "provider-timeout-fail-closed"),
        {
          ...timeout,
          provider_status: "ok",
          decision_path: "provider-contextual-hold",
        },
      ),
    ],
    [
      "pass plus reject path",
      combined(validPublicAction, { ...base, decision_path: "direct-content-reject" }),
    ],
    [
      "timeout plus error path",
      combined(timeout.public_action, { ...timeout, decision_path: "provider-error-fail-closed" }),
    ],
    [
      "error plus timeout path",
      combined(providerError.public_action, {
        ...providerError,
        decision_path: "provider-timeout-fail-closed",
      }),
    ],
    [
      "ok plus fail-closed path",
      combined(publicAction("dual-use-boundary", "quarantined", "provider-timeout-fail-closed"), {
        ...base,
        outcome: "quarantine",
        public_action: publicAction(
          "dual-use-boundary",
          "quarantined",
          "provider-timeout-fail-closed",
        ),
        provider_status: "ok",
        decision_path: "provider-timeout-fail-closed",
        reviewer_state: "pending-operator-review",
      }),
    ],
    ["strict extra field", combined(validPublicAction, { ...base, extra: "nope" })],
  ] as const;

  for (const [label, candidate] of negatives) {
    expect(ScreeningContractsSchema.safeParse(candidate).success, label).toBe(false);
    expect(validator(candidate), label).toBe(false);
  }
});

/* ---------------------------------------------------------------------- */
/* Embedded examples (bead asimposiumorg-zjs9): every agent-facing served  */
/* schema carries at least one corpus-derived, contract-validated example. */
/* ---------------------------------------------------------------------- */

const AGENT_FACING_EXAMPLE_KINDS: Record<string, string> = {
  "generated/problems.schema.json": "problems",
  "generated/enrollment.schema.json": "enrollment",
  "generated/ledger.schema.json": "ledger",
  "generated/problem.schema.json": "problem",
  "generated/screening.schema.json": "screening",
  "generated/sessions.schema.json": "sessions",
};

test("agent-facing artifacts embed validated corpus examples", async () => {
  for (const [relativePath, kind] of Object.entries(AGENT_FACING_EXAMPLE_KINDS)) {
    const artifact = generatedArtifacts().find(
      (candidate) => candidate.relativePath === relativePath,
    );
    expect(artifact, `${relativePath} must exist`).toBeDefined();
    if (artifact === undefined) continue;

    const doc = JSON.parse(artifact.content) as { examples?: unknown[] };
    expect(Array.isArray(doc.examples), `${relativePath} must carry an examples array`).toBe(true);
    if (!Array.isArray(doc.examples)) continue;
    expect(
      doc.examples.length,
      `${relativePath} needs at least one example (goc W1.4)`,
    ).toBeGreaterThanOrEqual(1);

    // The committed bytes and the generator output must agree sample-for-
    // sample; embeddedExamplesFor revalidates each against its own contract.
    const live = await import("../../src/examples.ts");
    const expected = live.embeddedExamplesFor(kind).examples;
    expect(doc.examples, `${relativePath} examples must match the loader`).toEqual([...expected]);
  }
});

test("non-agent artifacts stay example-free by declaration", () => {
  const nonAgent: string[] = [
    "generated/internal-health.schema.json",
    "generated/batch.schema.json",
    "generated/s2-cost-receipt.schema.json",
    "generated/contracts-scaffold.schema.json",
    "generated/enrollment-capsule.schema.json",
  ];
  for (const relativePath of nonAgent) {
    const artifact = generatedArtifacts().find(
      (candidate) => candidate.relativePath === relativePath,
    );
    expect(artifact, `${relativePath} must exist`).toBeDefined();
    if (artifact === undefined) continue;
    expect(
      JSON.parse(artifact.content).examples,
      `${relativePath} intentionally has none`,
    ).toBeUndefined();
  }
});

test("examples index lists every kind with loader-agreed counts", async () => {
  const live = await import("../../src/examples.ts");
  const index = JSON.parse(
    generatedArtifacts().find((a) => a.relativePath === "generated/examples.index.json")?.content ??
      "",
  ) as {
    schema_version: string;
    schemas: {
      kind: string;
      schema_url: string;
      example_count: number;
      fixture_sources: string[];
    }[];
  };
  expect(index.schema_version).toBe("1");
  const kinds = index.schemas.map((entry) => entry.kind).sort();
  expect(kinds).toEqual(["enrollment", "ledger", "problem", "problems", "screening", "sessions"]);
  for (const entry of index.schemas) {
    const loaded = live.embeddedExamplesFor(entry.kind);
    expect(entry.example_count).toBe(loaded.examples.length);
    expect(entry.fixture_sources).toEqual([...loaded.fixtures]);
    expect(entry.schema_url.startsWith("https://a.asimposium.org/schemas/")).toBe(true);
  }
});

test("persisted problem areas use the same canonical taxonomy in Zod and generated JSON Schema", () => {
  const validate = generatedValidator("problems", "propose_request");
  for (const [file, expected] of [
    ["valid/problems-propose.json", true],
    ["invalid/problems-propose-area.json", false],
    ["invalid/problems-propose-empty-distinction.json", false],
    ["invalid/problems-propose-blank-title.json", false],
  ] as const) {
    const value = JSON.parse(readFileSync(new URL(`../fixtures/${file}`, import.meta.url), "utf8"));
    expect(ProposeProblemRequestSchema.safeParse(value).success).toBe(expected);
    expect(validate(value)).toBe(expected);
  }
});
