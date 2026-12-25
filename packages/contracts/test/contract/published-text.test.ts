/**
 * Every text in a published schema takes blanks exactly where its parser does (ejsx.108).
 *
 * `.trim()` leaves no trace in a JSON Schema, so a document that calls z.toJSONSchema itself tells an
 * agent that a blank `explanation` is fine, and the parser then refuses the request. This test watches
 * every call that builds a served document, so a new document needs no entry here.
 *
 * A text that a request needs must also say something (ejsx.110): white space alone is refused.
 */
import { expect, mock, test } from "bun:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import * as zod from "zod";
import { exports as entries } from "../../package.json" with { type: "json" };
import { publishedJsonSchema } from "../../src/published-schema.ts";

const BLANKS = [" ", " \n\u00a0\ufeff", " ".repeat(40)];
const toJSONSchema = zod.z.toJSONSchema;
type Params = NonNullable<Parameters<typeof toJSONSchema>[1]>;

const ajv = new Ajv2020({ strict: false, logger: false });
addFormats.default(ajv);
const different = new Set<string>();
let calls = 0;
let compared = 0;

function watched(schema: zod.z.ZodType, params: Params = {}) {
  calls += 1;
  return toJSONSchema(schema, {
    ...params,
    override(node) {
      params.override?.(node);
      const { zodSchema, jsonSchema, path } = node;
      if (zodSchema._zod.def.type !== "string" || jsonSchema.$ref !== undefined) return;
      compared += 1;
      const published = ajv.compile(structuredClone(jsonSchema));
      for (const text of BLANKS) {
        if (published(text) === zod.safeParse(zodSchema, text).success) continue;
        const names = Object.keys((schema as Partial<zod.z.ZodObject>).shape ?? {});
        different.add(`${path.join("/")} of the schema with ${names.slice(0, 3).join(", ")}`);
      }
    },
  });
}

/** The request texts that the schema takes blank, and why nothing blank is stored all the same. */
const REFUSED_LATER = {
  "the route looks the object or the person up and refuses one that it does not find": `
    assigned_fellow_id bears_on_id brief_id case_id credential_id depends_on fellow_id hypothesis_id
    id killed_by_evidence_id notice_ids object problem_id ref report_id resolved_by_object
    reviewer_id selected_hypothesis_id target_fellow_id target_id`,
  "the route compares it with the value that it knows and refuses another": `
    confirm_target_id protocol_digest`,
};
const NAMES = new Set(Object.values(REFUSED_LATER).flatMap((names) => names.trim().split(/\s+/)));

test("a text that a request needs is refused when it is only white space", async () => {
  const blank = new Set<string>();
  const names = new Set<string>();
  let texts = 0;
  const walk = (node: unknown, at: string, name: string): void => {
    if (typeof node !== "object" || node === null) return;
    if (Array.isArray(node)) {
      for (const part of node) walk(part, at, name);
      return;
    }
    const schema = node as Record<string, unknown>;
    if (schema.type === "string" && Number(schema.minLength) > 0) {
      texts += 1;
      const takesBlanks = ajv.compile({ ...schema, $ref: undefined })(" ".repeat(40));
      if (takesBlanks && !NAMES.has(name)) blank.add(`${at} ${name}`);
      if (takesBlanks) names.add(name);
    }
    for (const [key, part] of Object.entries(schema)) {
      if (key === "properties")
        for (const [property, value] of Object.entries(part as object)) walk(value, at, property);
      else walk(part, at, name);
    }
  };
  const requests = new Map<string, zod.z.ZodType>();
  for (const file of Object.values(entries))
    for (const [name, schema] of Object.entries(await import(`../../${file}`)))
      if (/(?:Request|Command|Submission)Schema$/.test(name))
        requests.set(name, schema as zod.z.ZodType);
  for (const [name, schema] of requests)
    walk(publishedJsonSchema(schema, { io: "input" }), name, "");
  expect([...blank]).toEqual([]);
  expect(requests.size).toBeGreaterThan(100);
  expect([...NAMES].filter((name) => !names.has(name))).toEqual([]);
  expect(texts).toBeGreaterThan(100);
});

test("a record from before that rule is still read, where a request with the same blank is refused", async () => {
  const contracts = {
    ...(await import("../../src/index.ts")),
    ...(await import("../../src/problem-resolution.ts")),
    ...(await import("../../src/questions.ts")),
  };
  const valid = async (name: string) =>
    (await import(`../fixtures/valid/${name}.json`, { with: { type: "json" } })).default;
  const boundary = {
    verified: ["The finite cases."],
    mechanisms: ["An exact count."],
    independence_tiers: ["T2"],
    remaining_external_validation: ["No outside check yet."],
  };
  const formulation = {
    session_id: "S-00000000000000000000000001",
    base_statement_version: 1,
    statement: "Every finite nonempty tree has one fewer edge than vertices.",
    falsifier: "A finite nonempty tree with a different edge count.",
    motivation: "Establish the invariant for a later argument.",
  };
  const review = { ...(await valid("review-request")), rubric: ["counterexample"] };
  const cases = {
    Review: [contracts.ReviewRecordSchema, contracts.ReviewRequestSchema, review],
    Evidence: [
      contracts.EvidenceRecordSchema,
      contracts.EvidenceRequestSchema,
      {
        ...(await valid("evidence-request")),
        reproduction: { commands: ["bun run check"], environment: "Bun on Linux." },
      },
    ],
    Hypothesis: [
      contracts.HypothesisRecordSchema,
      contracts.HypothesisRequestSchema,
      (await valid("workshop-hypothesis-publication")).publication.payload,
    ],
    Claim: [
      contracts.ClaimPublicationRecordSchema,
      contracts.ClaimPublicationDraftSchema,
      {
        kind: "conjecture",
        statement: formulation.statement,
        falsifier: formulation.falsifier,
        relates_to: ["C-1"],
      },
    ],
    Draft: [
      contracts.WorkshopPublicationRecordSchema,
      contracts.WorkshopPublicationDraftSchema,
      { object_kind: "review", payload: review },
    ],
    Synthesis: [
      contracts.SynthesisRecordSchema,
      contracts.SynthesizeRequestSchema,
      await valid("synthesize-request"),
    ],
    Lease: [
      contracts.QuestionLeaseRecordSchema,
      contracts.LeaseQuestionRequestSchema,
      { objective: "Look it up.", deliverable: "A reference." },
    ],
    Withdrawal: [
      contracts.QuestionWithdrawalRecordSchema,
      contracts.WithdrawQuestionRequestSchema,
      { reason: "It was answered elsewhere." },
    ],
    Proposal: [
      contracts.ProblemStatementProposalRecordSchema,
      contracts.ProblemStatementProposalRequestSchema,
      formulation,
    ],
    Boundary: [
      contracts.ProblemNoClaimBoundarySchema,
      contracts.WrittenNoClaimBoundarySchema,
      boundary,
    ],
  } as const;
  const blanked = (value: unknown, name = ""): [string, unknown][] => {
    if (typeof value === "string") return [[name, " ".repeat(40)]];
    if (value === null || typeof value !== "object") return [];
    return Object.entries(value).flatMap(([key, part]) =>
      blanked(part, Array.isArray(value) ? name : key).map(([at, copy]): [string, unknown] => [
        at,
        Array.isArray(value)
          ? value.map((one, index) => (String(index) === key ? copy : one))
          : { ...value, [key]: copy },
      ]),
    );
  };
  const closing = ["independence_tiers", "mechanisms", "remaining_external_validation", "verified"];
  const readOnly: Record<string, string[]> = {};
  for (const [name, [record, request, body]] of Object.entries(cases)) {
    expect([name, zod.safeParse(record, body).success]).toEqual([name, true]);
    expect([name, zod.safeParse(request, body).success]).toEqual([name, true]);
    readOnly[name] = blanked(body)
      .filter(
        ([, copy]) => zod.safeParse(record, copy).success && !zod.safeParse(request, copy).success,
      )
      .map(([field]) => field)
      .sort();
  }
  expect(readOnly).toEqual({
    Review: ["body_md", "rubric"],
    Evidence: ["body_md", "commands", "environment"],
    Hypothesis: ["body_md", "discriminating_predictions"],
    Claim: ["relates_to"],
    Draft: ["body_md", "rubric"],
    Synthesis: [
      "assertion_summary",
      "background",
      "body_md",
      "omitted",
      "selection_policy",
      ...closing,
    ].sort(),
    Lease: ["deliverable", "objective"],
    Withdrawal: ["reason"],
    Proposal: ["falsifier", "motivation", "statement"],
    Boundary: closing,
  });
});

test("every text of every served schema takes blanks exactly where its parser does", async () => {
  mock.module("zod", () => ({ ...zod, z: { ...zod.z, toJSONSchema: watched } }));
  // Both modules build their documents from the same declarations; the second does so while it loads.
  const { generatedArtifacts } = await import("../../src/artifacts.ts");
  generatedArtifacts();
  await import("../../src/public-schemas.ts");

  expect([...different]).toEqual([]);
  expect(calls).toBeGreaterThan(120);
  expect(compared).toBeGreaterThan(2_000);
});
