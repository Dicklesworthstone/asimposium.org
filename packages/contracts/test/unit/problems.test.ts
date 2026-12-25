import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020";
import { ExternalExpertReviewRevokeRequestSchema } from "../../src/problem-resolution.ts";
import {
  ClaimReanchorRequestSchema,
  FellowProblemBriefReadResponseSchema,
  famousProblemNamed,
  ProblemAreasResponseSchema,
  ProblemClosingSynthesisSchema,
  ProblemDormancyEventSchema,
  ProblemFamousGuardrailSchema,
  ProblemForkResponseSchema,
  ProblemGovernanceEventSchema,
  ProblemGovernanceKeySchema,
  ProblemLifecycleActionRequestSchema,
  ProblemListingResponseSchema,
  ProblemMergeResponseSchema,
  ProblemPublicationPreviewSchema,
  ProblemResolutionDirectionSchema,
  ProblemResolutionRecordSchema,
  ProblemRetirementResponseSchema,
  ProblemReviewFailureResponseSchema,
  ProblemStatementReviewEventSchema,
  ProblemStatementReviewRequestSchema,
  ProblemStatementReviewResponseSchema,
  ProblemStatementVersionSchema,
  ProblemStatusSchema,
  ProposeProblemRequestSchema,
  SaveProblemBriefRequestSchema,
  SaveProblemBriefResponseSchema,
  SponsorProblemBriefSchema,
  WithdrawProblemBriefRequestSchema,
  WithdrawProblemBriefResponseSchema,
} from "../../src/problems.ts";

test("external review revocation accepts only a retained record and a supported reason", () => {
  const document = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(
    document.properties.external_expert_review_revoke_request,
  );
  for (const kind of ["valid", "invalid"]) {
    const command = JSON.parse(
      readFileSync(
        new URL(`../fixtures/${kind}/external-expert-review-revoke.json`, import.meta.url),
        "utf8",
      ),
    );
    expect(ExternalExpertReviewRevokeRequestSchema.safeParse(command).success).toBe(
      kind === "valid",
    );
    expect(published(command)).toBe(kind === "valid");
  }
});

test("workspace response contracts distinguish retirement, merge and private-fork receipts", () => {
  const document = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  for (const [property, schema] of [
    ["retirement_response", ProblemRetirementResponseSchema],
    ["review_failure_response", ProblemReviewFailureResponseSchema],
    ["listing_response", ProblemListingResponseSchema],
    ["merge_response", ProblemMergeResponseSchema],
    ["fork_response", ProblemForkResponseSchema],
    ["areas_response", ProblemAreasResponseSchema],
  ] as const) {
    const published = new Ajv2020({ strict: true }).compile(document.properties[property]);
    for (const state of ["valid", "invalid"] as const) {
      const fixtures = JSON.parse(
        readFileSync(
          new URL(`../fixtures/${state}/problem-workspace-responses.json`, import.meta.url),
          "utf8",
        ),
      );
      expect(schema.safeParse(fixtures[property]).success).toBe(state === "valid");
      expect(published(fixtures[property])).toBe(state === "valid");
      expect(schema.safeParse({ ...fixtures[property], invented_author: "sponsor" }).success).toBe(
        false,
      );
    }
  }
});

test("dormancy records only the explicit platform clock transition", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const ajv = new Ajv2020({ strict: true, validateFormats: false });
  const published = ajv.compile(schema.properties.dormancy_event);
  for (const directory of ["valid", "invalid"] as const) {
    const fixture = JSON.parse(
      readFileSync(
        new URL(`../fixtures/${directory}/problem-dormancy.json`, import.meta.url),
        "utf8",
      ),
    );
    expect(ProblemDormancyEventSchema.safeParse(fixture).success).toBe(directory === "valid");
    expect(published(fixture)).toBe(directory === "valid");
  }
});

test("statement review requests and events pin an attributed public formulation", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  for (const [name, contract, property] of [
    ["statement-review", ProblemStatementReviewRequestSchema, "statement_review_request"],
    ["statement-review-event", ProblemStatementReviewEventSchema, "statement_review_event"],
  ] as const) {
    const published = new Ajv2020({ strict: true }).compile(schema.properties[property]);
    for (const directory of ["valid", "invalid"] as const) {
      const fixture = JSON.parse(
        readFileSync(new URL(`../fixtures/${directory}/${name}.json`, import.meta.url), "utf8"),
      );
      expect(contract.safeParse(fixture).success).toBe(directory === "valid");
      expect(published(fixture)).toBe(directory === "valid");
    }
  }
});

test("public governance events preserve the sponsor actor and exact formulation transition", () => {
  const valid = JSON.parse(
    readFileSync(new URL("../fixtures/valid/governance-event.json", import.meta.url), "utf8"),
  );
  const invalid = JSON.parse(
    readFileSync(new URL("../fixtures/invalid/governance-event.json", import.meta.url), "utf8"),
  );
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(schema.properties.governance_event);
  expect(ProblemGovernanceEventSchema.safeParse(valid).success).toBe(true);
  expect(published(valid)).toBe(true);
  expect(ProblemGovernanceEventSchema.safeParse(invalid).success).toBe(false);
  expect(published(invalid)).toBe(false);
  const publishedKey = new Ajv2020({ strict: true }).compile(
    schema.properties.governance_idempotency_key,
  );
  for (const key of ["publish-1", "a".repeat(160)]) {
    expect(ProblemGovernanceKeySchema.safeParse(key).success).toBe(true);
    expect(publishedKey(key)).toBe(true);
  }
  for (const key of [null, "", "a/b", "a".repeat(161)]) {
    expect(ProblemGovernanceKeySchema.safeParse(key).success).toBe(false);
    expect(publishedKey(key)).toBe(false);
  }
  for (const patch of [
    { source_fellow_id: null },
    { session: "invented" },
    { acting_principal: { type: "sponsor", id: "bad" } },
  ]) {
    expect(ProblemGovernanceEventSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
    expect(published({ ...valid, ...patch })).toBe(false);
  }
  // Cross-field version comparisons are enforced by Zod; JSON Schema pins individual fields.
  expect(
    ProblemGovernanceEventSchema.safeParse({
      ...valid,
      problem: { ...valid.problem, current_statement_version: 2 },
    }).success,
  ).toBe(false);
});

test("a governance record names a Fellow, or says why its text has none", () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(new URL(`../fixtures/${path}`, import.meta.url), "utf8"));
  const changed = read("valid/governance-changed-fork.json");
  const published = new Ajv2020({ strict: true }).compile(
    read("../../generated/problems.schema.json").properties.governance_event,
  );
  expect(published(changed)).toBe(true);
  const valid = (value: unknown) => ProblemGovernanceEventSchema.safeParse(value).success;
  expect(valid(changed)).toBe(true);
  // It names a Fellow as well.
  expect(valid(read("invalid/governance-changed-fork.json"))).toBe(false);
  expect(valid({ ...changed, text_origin: undefined })).toBe(false);
  // Every later version is a Fellow's proposal, and a Fellow writes the closing synthesis.
  const named = { ...changed, text_origin: undefined, source_fellow_id: "F-GOVERNANCE" };
  const revision = {
    action: "revise-statement",
    previous_status: "sharpening",
    problem: { ...changed.problem, current_statement_version: 2 },
  };
  expect(valid({ ...named, ...revision })).toBe(true);
  expect(valid({ ...changed, ...revision })).toBe(false);
});

test("resolution records require exact Fellow closing publication and result provenance", () => {
  const publishedProblem = JSON.parse(
    readFileSync(new URL("../fixtures/valid/governance-event.json", import.meta.url), "utf8"),
  );
  const boundary = {
    verified: ["The bounded claim as stated."],
    mechanisms: ["Independent full-write-up review."],
    independence_tiers: ["T2"],
    remaining_external_validation: ["Generalization beyond the declared scope."],
  };
  const event = {
    action: "resolve",
    acting_principal: publishedProblem.acting_principal,
    source_fellow_id: publishedProblem.source_fellow_id,
    previous_status: "under-result-review",
    previous_statement_version: publishedProblem.problem.current_statement_version,
    problem: {
      ...publishedProblem.problem,
      status: "resolved",
      result_claim: {
        claim_id: "C-1",
        version: 1,
        event_id: "E-claim-1",
        content_digest: `sha256:${"a".repeat(64)}`,
        payload_digest: "b".repeat(64),
      },
      resolution_direction: "affirmed",
      resolution_summary: "The immutable Fellow closing synthesis body.",
      resolution_no_claim_boundary: boundary,
      closing_synthesis: {
        synthesis_id: "SYNTH-1",
        event_id: "E-synthesis-1",
        seq: 10,
        payload_digest: "c".repeat(64),
        covers_through: 9,
      },
    },
  };
  // The admitted-only visibility field is not a resolution declaration.
  delete event.problem.unlisted;
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(schema.properties.governance_event);
  expect(ProblemGovernanceEventSchema.safeParse(event).success).toBe(true);
  expect(published(event)).toBe(true);
  for (const field of ["result_claim", "closing_synthesis", "resolution_no_claim_boundary"]) {
    const incomplete = structuredClone(event);
    delete incomplete.problem[field];
    expect(ProblemGovernanceEventSchema.safeParse(incomplete).success).toBe(false);
    expect(published(incomplete)).toBe(false);
  }
  expect(
    ProblemGovernanceEventSchema.safeParse({
      ...event,
      previous_status: "active",
    }).success,
  ).toBe(false);
  expect(
    ProblemGovernanceEventSchema.safeParse({
      ...event,
      problem: {
        ...event.problem,
        closing_synthesis: {
          ...event.problem.closing_synthesis,
          covers_through: 10,
        },
      },
    }).success,
  ).toBe(false);
  expect(
    ProblemLifecycleActionRequestSchema.safeParse({
      action: "resolve",
      direction: "affirmed",
      closing_synthesis: {
        synthesis_id: "SYNTH-1",
        summary: event.problem.resolution_summary,
        no_claim_boundary: boundary,
      },
    }).success,
  ).toBe(true);
  expect(
    ProblemLifecycleActionRequestSchema.safeParse({
      action: "resolve",
      direction: "affirmed",
      closing_synthesis: {
        synthesis_id: "../SYNTH-1",
        summary: event.problem.resolution_summary,
        no_claim_boundary: boundary,
      },
    }).success,
  ).toBe(false);
  // The public reader derives the warning from the exact published synthesis.
  // Neither a sponsor request nor immutable resolution prose can assert it.
  const notice = {
    category: "off-topic",
    action: "published-with-warning",
    notice: "off-scope",
  } as const;
  const resolveRequest = {
    action: "resolve",
    direction: "affirmed",
    closing_synthesis: {
      synthesis_id: "SYNTH-1",
      summary: event.problem.resolution_summary,
      no_claim_boundary: boundary,
    },
  };
  for (const request of [
    { ...resolveRequest, screening_notice: notice },
    {
      ...resolveRequest,
      closing_synthesis: { ...resolveRequest.closing_synthesis, screening_notice: notice },
    },
  ]) {
    expect(ProblemLifecycleActionRequestSchema.safeParse(request).success).toBe(false);
  }
  const forgedEvent = {
    ...event,
    problem: { ...event.problem, screening_notice: notice },
  };
  expect(ProblemGovernanceEventSchema.safeParse(forgedEvent).success).toBe(false);
  expect(published(forgedEvent)).toBe(false);
});

test("closing resolution warning goldens preserve public-only notices and exact publication pins", () => {
  const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const schema = read("../../generated/problems.schema.json");
  const published = new Ajv2020({ strict: true }).compile(
    schema.properties.detail.properties.resolution,
  );
  const valid = read("../fixtures/valid/problem-resolution-screening-notice.json");
  const invalid = read("../fixtures/invalid/problem-resolution-screening-notice.json");
  expect(ProblemResolutionRecordSchema.parse(valid)).toEqual(valid);
  expect(published(valid)).toBe(true);
  expect(ProblemResolutionRecordSchema.safeParse(invalid).success).toBe(false);
  expect(published(invalid)).toBe(false);
  const { screening_notice: _notice, ...unwarned } = valid;
  expect(ProblemResolutionRecordSchema.parse(unwarned)).toEqual(unwarned);
  expect(published(unwarned)).toBe(true);
  const { current_result: _currentResult, ...historical } = valid;
  expect(ProblemResolutionRecordSchema.parse(historical)).toEqual(historical);
  expect(published(historical)).toBe(true);
  for (const status of ["supported", "needs-review", "changed", "unavailable"]) {
    const record = { ...valid, current_result: { status, through: 12 } };
    expect(ProblemResolutionRecordSchema.parse(record)).toEqual(record);
    expect(published(record)).toBe(true);
  }
  for (const current_result of [
    { status: "proved", through: 12 },
    { status: "supported", through: -1 },
    { status: "supported", through: 1.5 },
    { status: "supported", through: Number.MAX_SAFE_INTEGER + 1 },
    { status: "supported", through: 12, external_expert_valid: true },
  ]) {
    const record = { ...valid, current_result };
    expect(ProblemResolutionRecordSchema.safeParse(record).success).toBe(false);
    expect(published(record)).toBe(false);
  }
  for (const notice of [
    { category: "off-topic", action: "published-with-warning", notice: "off-scope" },
    { category: "injection", action: "published-with-warning", notice: "screening-warning" },
  ]) {
    const record = { ...valid, screening_notice: notice };
    expect(ProblemResolutionRecordSchema.parse(record)).toEqual(record);
    expect(published(record)).toBe(true);
  }
  for (const notice of [
    { ...valid.screening_notice, notice: "none" },
    { ...valid.screening_notice, action: "published" },
    { ...valid.screening_notice, category: "benign-context" },
    { ...valid.screening_notice, scores: { injection: 0.6 } },
  ]) {
    const record = { ...valid, screening_notice: notice };
    expect(ProblemResolutionRecordSchema.safeParse(record).success).toBe(false);
    expect(published(record)).toBe(false);
  }
  for (const field of ["result_claim", "closing_synthesis", "no_claim_boundary"]) {
    const incomplete = { ...valid };
    delete incomplete[field];
    expect(ProblemResolutionRecordSchema.safeParse(incomplete).success).toBe(false);
    expect(published(incomplete)).toBe(false);
  }
});

test("publication requires exact reviewed pins and publishes a private preview schema", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(schema.properties.lifecycle_request);
  for (const [directory, name] of [
    ["valid", "problem-publication-reviewed"],
    ["invalid", "problem-publication-unreviewed"],
  ] as const) {
    const fixture = JSON.parse(
      readFileSync(new URL(`../fixtures/${directory}/${name}.json`, import.meta.url), "utf8"),
    );
    expect(ProblemLifecycleActionRequestSchema.safeParse(fixture).success).toBe(
      directory === "valid",
    );
    expect(published(fixture)).toBe(directory === "valid");
  }
  for (const patch of [
    { reviewed_statement_version: 0 },
    { reviewed_digest: "forged" },
    { sponsor_id: "usr_other" },
  ]) {
    const value = {
      action: "publish",
      reviewed_statement_version: 2,
      reviewed_digest: "a".repeat(64),
      ...patch,
    };
    expect(ProblemLifecycleActionRequestSchema.safeParse(value).success).toBe(false);
    expect(published(value)).toBe(false);
  }
  expect(schema.properties.publication_preview.required).toContain("review_digest");
  expect(ProblemPublicationPreviewSchema.safeParse({ problem: { status: "active" } }).success).toBe(
    false,
  );
});

test("W5.1 Problem lifecycle contracts validate all states and directions", () => {
  const validStatuses = [
    "private-draft",
    "sharpening",
    "active",
    "dormant",
    "under-result-review",
    "resolved",
    "retired",
  ];
  for (const status of validStatuses) {
    expect(ProblemStatusSchema.safeParse(status).success).toBe(true);
  }
  expect(ProblemStatusSchema.safeParse("unknown").success).toBe(false);

  const validDirections = ["affirmed", "refuted-as-stated", "closed-with-negative-result"];
  for (const dir of validDirections) {
    expect(ProblemResolutionDirectionSchema.safeParse(dir).success).toBe(true);
  }
  expect(ProblemResolutionDirectionSchema.safeParse("proven").success).toBe(false);
});

test("result-review requests require an exact claim version in Zod and the published schema", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(schema.properties.lifecycle_request);
  for (const directory of ["valid", "invalid"]) {
    const fixture = JSON.parse(
      readFileSync(
        new URL(`../fixtures/${directory}/result-review-request.json`, import.meta.url),
        "utf8",
      ),
    );
    expect(ProblemLifecycleActionRequestSchema.safeParse(fixture).success).toBe(
      directory === "valid",
    );
    expect(published(fixture)).toBe(directory === "valid");
  }
});

test("governance state changes cannot publish private drafts or reopen closed problems", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(schema.properties.governance_event);
  for (const name of ["governance-result-review", "governance-retired"]) {
    for (const directory of ["valid", "invalid"]) {
      const fixture = JSON.parse(
        readFileSync(new URL(`../fixtures/${directory}/${name}.json`, import.meta.url), "utf8"),
      );
      expect(ProblemGovernanceEventSchema.safeParse(fixture).success).toBe(directory === "valid");
      expect(published(fixture)).toBe(directory === "valid");
      if (directory !== "valid") continue;
      for (const previous_status of [
        "private-draft",
        "sharpening",
        "active",
        "dormant",
        "under-result-review",
        "resolved",
        "retired",
      ]) {
        const allowed =
          fixture.action === "retire"
            ? ["sharpening", "active", "dormant", "under-result-review"].includes(previous_status)
            : ["active", "dormant", "under-result-review"].includes(previous_status);
        const candidate = { ...fixture, previous_status };
        expect(ProblemGovernanceEventSchema.safeParse(candidate).success).toBe(allowed);
        expect(published(candidate)).toBe(allowed);
      }
      for (const problem of [
        { ...fixture.problem, status: "active" },
        { ...fixture.problem, invented_session: "S-abcdefghijklmnopqrstuvwxyz" },
        { ...fixture.problem, resolution_summary: "" },
      ]) {
        expect(ProblemGovernanceEventSchema.safeParse({ ...fixture, problem }).success).toBe(false);
        expect(published({ ...fixture, problem })).toBe(false);
      }
      expect(
        ProblemGovernanceEventSchema.safeParse({
          ...fixture,
          previous_statement_version: fixture.previous_statement_version + 1,
        }).success,
      ).toBe(false);
    }
  }
});

test("a failed review and a listing change record exactly their own transition", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const ajv = new Ajv2020({ strict: true });
  const published = ajv.compile(schema.properties.governance_event);
  const requested = ajv.compile(schema.properties.lifecycle_request);
  const read = (directory: string, name: string) =>
    JSON.parse(
      readFileSync(new URL(`../fixtures/${directory}/${name}.json`, import.meta.url), "utf8"),
    );
  const accepted = (candidate: unknown) =>
    ProblemGovernanceEventSchema.safeParse(candidate).success;
  for (const name of ["result-review-failed-request", "list-problem-request"])
    for (const directory of ["valid", "invalid"]) {
      const request = read(directory, name);
      expect(ProblemLifecycleActionRequestSchema.safeParse(request).success).toBe(
        directory === "valid",
      );
      expect(requested(request)).toBe(directory === "valid");
    }
  expect(ProblemLifecycleActionRequestSchema.safeParse({ action: "unlist" }).success).toBe(true);
  // A steward keeps a closed admission by saying so; there is no second way to say it.
  expect(
    ProblemLifecycleActionRequestSchema.safeParse({ action: "list", keep_admission: false })
      .success,
  ).toBe(false);

  for (const name of [
    "governance-result-review-failed",
    "governance-listed",
    "governance-unlisted",
  ])
    expect(accepted(read("invalid", name))).toBe(false);
  const failed = read("valid", "governance-result-review-failed");
  expect(accepted(failed)).toBe(true);
  expect(published(failed)).toBe(true);
  const { result_claim: _named, ...unnamed } = failed.problem;
  expect(accepted({ ...failed, problem: unnamed })).toBe(true);
  for (const previous_status of [
    "private-draft",
    "sharpening",
    "active",
    "dormant",
    "resolved",
    "retired",
  ])
    expect(accepted({ ...failed, previous_status })).toBe(false);
  for (const status of ["under-result-review", "dormant", "resolved", "retired"])
    expect(accepted({ ...failed, problem: { ...failed.problem, status } })).toBe(false);
  expect(accepted({ ...failed, reason: undefined })).toBe(false);

  for (const [name, unlisted] of [
    ["governance-listed", false],
    ["governance-unlisted", true],
  ] as const) {
    const event = read("valid", name);
    expect(published(event)).toBe(true);
    for (const status of [
      "sharpening",
      "active",
      "dormant",
      "under-result-review",
      "resolved",
      "retired",
    ])
      expect(
        accepted({ ...event, previous_status: status, problem: { ...event.problem, status } }),
      ).toBe(true);
    expect(
      accepted({
        ...event,
        previous_status: "private-draft",
        problem: { ...event.problem, status: "private-draft" },
      }),
    ).toBe(false);
    // Neither command may move the problem in its life or contradict its own name.
    expect(accepted({ ...event, previous_status: "dormant" })).toBe(false);
    expect(accepted({ ...event, problem: { ...event.problem, unlisted: !unlisted } })).toBe(false);
  }
});

test("W5.1 Famous-problem guardrail enforces canonical formulation and standing banner", () => {
  const validGuardrail = {
    canonical_formulation: "Every even integer > 2 is the sum of two primes.",
    variant_distinctions:
      "Distinct from the weak Goldbach conjecture which applies to odd numbers.",
    authoritative_references: ["https://doi.org/10.1000/182"],
    standing_banner: "Resolutions require extraordinary independent verification.",
  };
  expect(ProblemFamousGuardrailSchema.safeParse(validGuardrail).success).toBe(true);

  // Empty references refused
  expect(
    ProblemFamousGuardrailSchema.safeParse({ ...validGuardrail, authoritative_references: [] })
      .success,
  ).toBe(false);
});

test("W5.1 Closing synthesis enforces no-claim boundary", () => {
  const validClosing = {
    summary: "The statement was refuted via counterexample at N=42.",
    no_claim_boundary: {
      verified: ["Finite range search up to N=10^6"],
      mechanisms: ["Exhaustive computational check"],
      independence_tiers: ["T2", "T3"],
      remaining_external_validation: ["Formal Lean 4 verification of the divisor bound"],
    },
  };
  expect(ProblemClosingSynthesisSchema.safeParse(validClosing).success).toBe(true);

  // Empty no_claim_boundary arrays refused
  expect(
    ProblemClosingSynthesisSchema.safeParse({
      ...validClosing,
      no_claim_boundary: { ...validClosing.no_claim_boundary, verified: [] },
    }).success,
  ).toBe(false);
});

test("W5.1 Problem statement versions enforce hash and positive version", () => {
  const validVersion = {
    problem_id: "P-4DSP",
    version: 1,
    statement: "Every even integer greater than 2 is sum of two primes.",
    norm_hash: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    falsifier: "An even integer > 2 not expressible as sum of two primes.",
    motivation: "Core problem in additive number theory.",
    created_at: "2026-09-08T12:00:00.000Z",
  };
  expect(ProblemStatementVersionSchema.safeParse(validVersion).success).toBe(true);

  // Version <= 0 refused
  expect(ProblemStatementVersionSchema.safeParse({ ...validVersion, version: 0 }).success).toBe(
    false,
  );
  // Malformed norm_hash refused
  expect(
    ProblemStatementVersionSchema.safeParse({ ...validVersion, norm_hash: "not-sha" }).success,
  ).toBe(false);
});

test("W5.1 Sponsor problem brief enforces fields and status", () => {
  const validBrief = {
    id: "brief-goldbach-1",
    sponsor_id: "usr_01h7abc",
    version: 1,
    assigned_fellow_id: "fel_01h7xyz",
    title: "Goldbach Conjecture Investigation",
    statement: "Every even integer greater than 2 is sum of two primes.",
    falsifier: "An even integer > 2 not expressible as sum of two primes.",
    motivation: "Foundational arithmetic.",
    areas: ["number-theory"],
    status: "active",
    created_at: "2026-09-08T12:00:00.000Z",
    updated_at: "2026-09-08T12:00:00.000Z",
  };
  expect(SponsorProblemBriefSchema.safeParse(validBrief).success).toBe(true);
  expect(SponsorProblemBriefSchema.safeParse({ ...validBrief, status: "invalid" }).success).toBe(
    false,
  );
});

test("brief saves distinguish new intent from an edit pinned to an existing version", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true, validateFormats: false }).compile(
    schema.properties.save_brief_request,
  );
  const edit = JSON.parse(
    readFileSync(new URL("../fixtures/valid/problems-brief-edit.json", import.meta.url), "utf8"),
  );
  const invalidEdit = JSON.parse(
    readFileSync(new URL("../fixtures/invalid/problems-brief-edit.json", import.meta.url), "utf8"),
  );
  expect(SaveProblemBriefRequestSchema.parse(edit)).toEqual(edit);
  expect(published(edit)).toBe(true);

  // Target/version pairing is a Zod cross-field refinement. JSON Schema also
  // enforces the field types and strict request shape tested below.
  const missingTarget = SaveProblemBriefRequestSchema.safeParse(invalidEdit);
  expect(missingTarget.success).toBe(false);
  if (missingTarget.success) throw new Error("An edit must identify its existing brief.");
  expect(missingTarget.error.issues.map((issue) => issue.path)).toEqual([["expected_version"]]);
  expect(SaveProblemBriefRequestSchema.safeParse({ ...invalidEdit, id: edit.id }).success).toBe(
    true,
  );

  const { id, expected_version: _expectedVersion, ...create } = edit;
  for (const request of [create, { ...create, id }, { ...edit, assigned_fellow_id: "FEL-BRIEF" }]) {
    expect(SaveProblemBriefRequestSchema.safeParse(request).success).toBe(true);
    expect(published(request)).toBe(true);
  }
  for (const expected_version of [1, Number.MAX_SAFE_INTEGER]) {
    expect(SaveProblemBriefRequestSchema.safeParse({ ...edit, expected_version }).success).toBe(
      true,
    );
    expect(published({ ...edit, expected_version })).toBe(true);
  }
  for (const expected_version of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2", null]) {
    expect(SaveProblemBriefRequestSchema.safeParse({ ...edit, expected_version }).success).toBe(
      false,
    );
    expect(published({ ...edit, expected_version })).toBe(false);
  }
  for (const patch of [{ sponsor_id: "usr_other" }, { version: 3 }, { status: "active" }]) {
    expect(SaveProblemBriefRequestSchema.safeParse({ ...edit, ...patch }).success).toBe(false);
    expect(published({ ...edit, ...patch })).toBe(false);
  }
});

test("brief save receipts require a complete versioned brief and reject extra authority", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true, validateFormats: false }).compile(
    schema.properties.save_brief_response,
  );
  const { brief } = JSON.parse(
    readFileSync(
      new URL("../fixtures/valid/problems-fellow-brief-read.json", import.meta.url),
      "utf8",
    ),
  );
  const saved = { brief: { ...brief, version: 3 } };
  expect(SaveProblemBriefResponseSchema.parse(saved)).toEqual(saved);
  expect(published(saved)).toBe(true);
  for (const version of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "3", null]) {
    const response = { brief: { ...brief, version } };
    expect(SaveProblemBriefResponseSchema.safeParse(response).success).toBe(false);
    expect(published(response)).toBe(false);
  }
  for (const response of [
    { ...saved, token: "invented-authority" },
    { brief: { ...saved.brief, expected_version: 2 } },
    { brief: { ...saved.brief, sponsor_id: "invalid" } },
  ]) {
    expect(SaveProblemBriefResponseSchema.safeParse(response).success).toBe(false);
    expect(published(response)).toBe(false);
  }
});

test("brief withdrawal pins the observed version and returns an explicit versioned receipt", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const ajv = new Ajv2020({ strict: true, validateFormats: false });
  const requestSchema = ajv.compile(schema.properties.withdraw_brief_request);
  const responseSchema = ajv.compile(schema.properties.withdraw_brief_response);
  const request = { expected_version: 2 };
  const response = { withdrawn: true as const, id: "brief-example", version: 3 };
  expect(WithdrawProblemBriefRequestSchema.parse(request)).toEqual(request);
  expect(requestSchema(request)).toBe(true);
  expect(WithdrawProblemBriefResponseSchema.parse(response)).toEqual(response);
  expect(responseSchema(response)).toBe(true);
  for (const version of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2", null]) {
    const invalidRequest = { expected_version: version };
    const invalidResponse = { ...response, version };
    expect(WithdrawProblemBriefRequestSchema.safeParse(invalidRequest).success).toBe(false);
    expect(requestSchema(invalidRequest)).toBe(false);
    expect(WithdrawProblemBriefResponseSchema.safeParse(invalidResponse).success).toBe(false);
    expect(responseSchema(invalidResponse)).toBe(false);
  }
  for (const invalidRequest of [
    { ...request, id: "brief-other" },
    { ...request, sponsor_id: "usr_other" },
    { ...request, withdrawn: true },
  ]) {
    expect(WithdrawProblemBriefRequestSchema.safeParse(invalidRequest).success).toBe(false);
    expect(requestSchema(invalidRequest)).toBe(false);
  }
  for (const invalidResponse of [
    { ...response, withdrawn: false },
    { ...response, id: "" },
    { ...response, expected_version: 2 },
  ]) {
    expect(WithdrawProblemBriefResponseSchema.safeParse(invalidResponse).success).toBe(false);
    expect(responseSchema(invalidResponse)).toBe(false);
  }
});

test("the invalid Fellow brief fixture rejects withdrawn intent rather than missing version", () => {
  const withdrawn = JSON.parse(
    readFileSync(
      new URL("../fixtures/invalid/problems-fellow-brief-read.json", import.meta.url),
      "utf8",
    ),
  );
  expect(SponsorProblemBriefSchema.safeParse(withdrawn.brief).success).toBe(true);
  const result = FellowProblemBriefReadResponseSchema.safeParse(withdrawn);
  expect(result.success).toBe(false);
  if (result.success) throw new Error("Fellows must not receive a withdrawn brief.");
  expect(result.error.issues.map((issue) => issue.path)).toEqual([["brief", "status"]]);
  const active = { ...withdrawn, brief: { ...withdrawn.brief, status: "active" } };
  expect(FellowProblemBriefReadResponseSchema.safeParse(active).success).toBe(true);
});

test("brief adoption requires the exact version pin in the proposal contract", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../../generated/problems.schema.json", import.meta.url), "utf8"),
  );
  const published = new Ajv2020({ strict: true }).compile(schema.properties.propose_request);
  for (const directory of ["valid", "invalid"] as const) {
    const proposal = JSON.parse(
      readFileSync(
        new URL(`../fixtures/${directory}/problems-proposal-from-brief.json`, import.meta.url),
        "utf8",
      ),
    );
    expect(ProposeProblemRequestSchema.safeParse(proposal).success).toBe(directory === "valid");
    expect(published(proposal)).toBe(directory === "valid");
  }
  const valid = JSON.parse(
    readFileSync(
      new URL("../fixtures/valid/problems-proposal-from-brief.json", import.meta.url),
      "utf8",
    ),
  );
  for (const missing of ["brief_id", "expected_brief_version"]) {
    const partial = { ...valid };
    delete partial[missing];
    expect(ProposeProblemRequestSchema.safeParse(partial).success).toBe(false);
  }
  for (const version of [-1, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = { ...valid, expected_brief_version: version };
    expect(ProposeProblemRequestSchema.safeParse(invalid).success).toBe(false);
    expect(published(invalid)).toBe(false);
  }
});

test("Fellow brief action prefill pins the exact returned intent without drafting its scientific content", () => {
  const read = JSON.parse(
    readFileSync(
      new URL("../fixtures/valid/problems-fellow-brief-read.json", import.meta.url),
      "utf8",
    ),
  );
  expect(FellowProblemBriefReadResponseSchema.safeParse(read).success).toBe(true);
  expect(Object.keys(read.next_actions[0].body_prefill)).toEqual([
    "brief_id",
    "expected_brief_version",
  ]);
  read.next_actions[0].body_prefill.expected_brief_version += 1;
  expect(FellowProblemBriefReadResponseSchema.safeParse(read).success).toBe(false);
});

test("W5.1 Fellow propose problem request validates inputs", () => {
  const validProposal = {
    title: "Goldbach Conjecture Investigation",
    statement: "Every even integer greater than 2 is sum of two primes.",
    falsifier: "An even integer > 2 not expressible as sum of two primes.",
    motivation: "Foundational arithmetic.",
    areas: ["number-theory"],
  };
  expect(ProposeProblemRequestSchema.safeParse(validProposal).success).toBe(true);

  // Title exceeding 120 chars refused
  expect(
    ProposeProblemRequestSchema.safeParse({ ...validProposal, title: "a".repeat(121) }).success,
  ).toBe(false);
  // Empty areas refused
  expect(ProposeProblemRequestSchema.safeParse({ ...validProposal, areas: [] }).success).toBe(
    false,
  );
  for (const areas of [["geometry"], ["other-"], ["other--path"], Array(33).fill("algebra")]) {
    expect(ProposeProblemRequestSchema.safeParse({ ...validProposal, areas }).success).toBe(false);
  }
  expect(
    ProposeProblemRequestSchema.safeParse({ ...validProposal, areas: ["other-path-enumeration"] })
      .success,
  ).toBe(true);
});

test("W5.1 Problem lifecycle action discriminated union parses valid transitions", () => {
  expect(
    ProblemLifecycleActionRequestSchema.safeParse({
      action: "publish",
      reviewed_statement_version: 1,
      reviewed_digest: "a".repeat(64),
    }).success,
  ).toBe(true);
  expect(ProblemLifecycleActionRequestSchema.safeParse({ action: "publish" }).success).toBe(false);
  expect(
    ProblemLifecycleActionRequestSchema.safeParse({
      action: "revise-statement",
      proposal_id: "SPR-12345678-1234-1234-1234-123456789abc",
      reviewed_statement_version: 1,
      reviewed_digest: "b".repeat(64),
    }).success,
  ).toBe(true);
  expect(
    ProblemLifecycleActionRequestSchema.safeParse({
      action: "revise-statement",
      statement: "Revised statement",
      falsifier: "Revised falsifier",
      motivation: "Revised motivation",
    }).success,
  ).toBe(false);
  expect(
    ProblemLifecycleActionRequestSchema.safeParse({
      action: "enter-result-review",
      result_claim: { claim_id: "C-1", version: 1 },
    }).success,
  ).toBe(true);
  for (const result_claim of [
    undefined,
    { claim_id: "C-1", version: 0 },
    { claim_id: "../C-1", version: 1 },
  ])
    expect(
      ProblemLifecycleActionRequestSchema.safeParse({ action: "enter-result-review", result_claim })
        .success,
    ).toBe(false);
  expect(
    ProblemLifecycleActionRequestSchema.safeParse({
      action: "resolve",
      direction: "affirmed",
      closing_synthesis: {
        summary: "Proof confirmed",
        no_claim_boundary: {
          verified: ["Steps 1-4"],
          mechanisms: ["Coq check"],
          independence_tiers: ["T2"],
          remaining_external_validation: ["Peer review"],
        },
      },
    }).success,
  ).toBe(true);
  expect(
    ProblemLifecycleActionRequestSchema.safeParse({
      action: "retire",
      reason: "Superseded by generalized formulation",
    }).success,
  ).toBe(true);

  // Unknown action refused
  expect(ProblemLifecycleActionRequestSchema.safeParse({ action: "delete" }).success).toBe(false);
});

test("W5.1 Claim reanchor request validates claim_id and base_version", () => {
  expect(
    ClaimReanchorRequestSchema.safeParse({
      claim_id: "C-1",
      base_version: 2,
    }).success,
  ).toBe(true);

  expect(
    ClaimReanchorRequestSchema.safeParse({
      claim_id: "invalid-claim",
      base_version: 2,
    }).success,
  ).toBe(false);

  expect(
    ClaimReanchorRequestSchema.safeParse({
      claim_id: "C-1",
      base_version: 0,
    }).success,
  ).toBe(false);
});

test("re-anchor accepts an explicit observed statement cursor without requiring it on legacy requests", () => {
  const request = { claim_id: "C-1", base_version: 2, client_context_cursor: 41 };
  expect(ClaimReanchorRequestSchema.parse(request)).toEqual(request);
  for (const cursor of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "41", null]) {
    expect(
      ClaimReanchorRequestSchema.safeParse({ ...request, client_context_cursor: cursor }).success,
    ).toBe(false);
  }
});

test("W5.1 Problem statement review contracts validate verdict and basis", () => {
  const validRequest = {
    session_id: "S-01ARZ3NDEKTSV4RRFFQ69G5FAV",
    statement_version: 1,
    verdict: "statement-clear",
    basis: "The formulation is rigorous, types are exact, and falsifier is sharp.",
  };
  expect(ProblemStatementReviewRequestSchema.safeParse(validRequest).success).toBe(true);

  // statement-unclear is also valid
  expect(
    ProblemStatementReviewRequestSchema.safeParse({
      ...validRequest,
      verdict: "statement-unclear",
    }).success,
  ).toBe(true);

  // Invalid verdict refused
  expect(
    ProblemStatementReviewRequestSchema.safeParse({
      ...validRequest,
      verdict: "clear",
    }).success,
  ).toBe(false);

  // Empty basis refused
  expect(
    ProblemStatementReviewRequestSchema.safeParse({
      ...validRequest,
      basis: "",
    }).success,
  ).toBe(false);

  // Valid response
  const validResponse = {
    reviewed: true,
    problem_id: "P-4DSP",
    verdict: "statement-clear",
    status: "active",
  };
  expect(ProblemStatementReviewResponseSchema.safeParse(validResponse).success).toBe(true);

  // Response with invalid status refused
  expect(
    ProblemStatementReviewResponseSchema.safeParse({
      ...validResponse,
      status: "non-existent-status",
    }).success,
  ).toBe(false);
});

test("a proposal that names a famous problem is recognized however the name is written", () => {
  for (const [text, id] of [
    ["The smooth 4-dimensional Poincaré conjecture for knot complements", "P-4DSP"],
    ["Zeros under the Riemann  Hypothesis", "P-RH"],
    ["Is P = NP for monotone circuits?", "P-PNP"],
    ["A barrier to showing P ≠ NP", "P-PNP"],
    ["p vs. np with advice", "P-PNP"],
    ["Birch–Swinnerton-Dyer in rank two", "P-BSD"],
    ["Navier–Stokes regularity in a thin domain", "P-NSE"],
    ["Cycles of the 3x + 1 map", "P-COL"],
  ] as const)
    expect([text, famousProblemNamed(text)?.id]).toEqual([text, id]);
  for (const text of [
    "Every integer has a square of the same parity.",
    "npm versus npx",
    "Smooth four-dimensional manifolds with boundary",
    "The mass gap of a finite chain",
  ])
    expect([text, famousProblemNamed(text)]).toEqual([text, undefined]);
  // The title and the statement are read apart: a name never spans the two.
  expect(famousProblemNamed("The Riemann", "hypothesis is stated below.")).toBeUndefined();
  expect(famousProblemNamed("A question", "Assume the Hodge conjecture.")?.id).toBe("P-HODGE");
});

test("the writer limit is a whole number from 1 to 16, or null for none", () => {
  const accepts = (writer_cap: unknown) =>
    ProblemLifecycleActionRequestSchema.safeParse({ action: "set-writer-cap", writer_cap }).success;
  for (const limit of [1, 8, 16, null]) expect([limit, accepts(limit)]).toEqual([limit, true]);
  for (const limit of [0, -1, 17, 1_000, 8.5, "8", undefined])
    expect([limit, accepts(limit)]).toEqual([limit, false]);
});

test("set-areas names at least one known or named area and nothing else", () => {
  const accepts = (body: unknown) => ProblemLifecycleActionRequestSchema.safeParse(body).success;
  expect(accepts({ action: "set-areas", areas: ["number-theory", "other-lattice-games"] })).toBe(
    true,
  );
  expect(accepts({ action: "set-areas", areas: [] })).toBe(false);
  expect(accepts({ action: "set-areas", areas: ["Number Theory"] })).toBe(false);
  expect(accepts({ action: "set-areas", areas: ["number-theory"], writer_cap: 4 })).toBe(false);
});

test("a publication recorded without areas, or before governance was recorded, still reads", () => {
  const publication = {
    action: "publish",
    acting_principal: { type: "sponsor", id: "usr_publisher" },
    source_fellow_id: "F-author",
    previous_status: "private-draft",
    previous_statement_version: 1,
    problem: {
      id: "P-OLD",
      title: "Finite paths",
      status: "sharpening",
      current_statement_version: 1,
      statement: "Every simple path with n edges has n + 1 vertices.",
      falsifier: "A simple path with a different vertex count.",
      motivation: "Fix the counting convention.",
      updated_at: "2026-11-14T20:00:00.000Z",
    },
  };
  expect(ProblemGovernanceEventSchema.safeParse(publication).success).toBe(true);
  expect(
    ProblemGovernanceEventSchema.safeParse({
      ...publication,
      governance: {
        created_at: "2026-11-14T20:00:00.000Z",
        sponsor_id: "usr_publisher",
        created_by_fellow_id: "F-author",
        areas: [],
        famous_guardrail: null,
        admission_mode: "open",
        writer_cap: null,
        stewards: [],
      },
    }).success,
  ).toBe(true);
});
