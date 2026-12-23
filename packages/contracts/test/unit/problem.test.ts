import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import {
  CONTRACT_PROBLEM_CODES,
  ContractProblemSchema,
  OPAQUE_PROBLEM_CODES,
  OpaqueProblemSchema,
  PROBLEM_TYPE_PREFIX,
  ProblemCodeSchema,
  ProblemDocumentSchema,
} from "../../src/problem.ts";

test("route recovery goldens agree in Zod and the published JSON Schema", async () => {
  const published = await Bun.file(
    new URL("../../generated/problem.schema.json", import.meta.url),
  ).json();
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  const validate = ajv.compile({
    $schema: published.$schema,
    $defs: published.$defs,
    ...published.properties.problem_document,
  });
  for (const [directory, name, valid] of [
    ["valid", "route-recovery", true],
    ["invalid", "route-recovery-policy", false],
    ["invalid", "route-recovery-external-url", false],
    ["invalid", "route-recovery-extra-body", false],
  ] as const) {
    const document = await Bun.file(
      new URL(`../fixtures/${directory}/${name}.json`, import.meta.url),
    ).json();
    expect(ProblemDocumentSchema.safeParse(document).success, name).toBe(valid);
    expect(validate(document), `${name}: ${ajv.errorsText(validate.errors)}`).toBe(valid);
  }
  const recovery = await Bun.file(
    new URL("../fixtures/valid/route-recovery.json", import.meta.url),
  ).json();
  for (const code of OPAQUE_PROBLEM_CODES.filter((code) => code !== "ROUTE_NOT_FOUND")) {
    const policy = { ...recovery, code, type: `${PROBLEM_TYPE_PREFIX}${code}` };
    expect(ProblemDocumentSchema.safeParse(policy).success, code).toBe(false);
    expect(validate(policy), code).toBe(false);
  }
});

const VALID_MINT_BODY_INVALID = new URL(
  "../fixtures/valid/problem-mint-body-invalid.json",
  import.meta.url,
);
const VALID_DEVICE_LOOKUP_BODY_INVALID = new URL(
  "../fixtures/valid/problem-device-lookup-body-invalid.json",
  import.meta.url,
);
const INVALID_DEVICE_LOOKUP_BODY_INVALID_UNTAUGHT = new URL(
  "../fixtures/invalid/problem-device-lookup-body-invalid-untaught.json",
  import.meta.url,
);
const INVALID_UNTAUGHT = new URL(
  "../fixtures/invalid/problem-mint-body-invalid-untaught.json",
  import.meta.url,
);
const INVALID_UNKNOWN_CODE = new URL(
  "../fixtures/invalid/problem-unknown-code.json",
  import.meta.url,
);
const INVALID_OPAQUE_WITH_TEACHING_FIELDS = new URL(
  "../fixtures/invalid/problem-opaque-with-teaching-fields.json",
  import.meta.url,
);
const INVALID_DEVICE_START_RATE_LIMITED_TAUGHT = new URL(
  "../fixtures/invalid/problem-device-start-rate-limited-taught.json",
  import.meta.url,
);
const INVALID_FELLOW_CLAIM_RATE_LIMITED_TAUGHT = new URL(
  "../fixtures/invalid/problem-fellow-claim-rate-limited-taught.json",
  import.meta.url,
);
const INVALID_FELLOW_CAP_REACHED_TAUGHT = new URL(
  "../fixtures/invalid/problem-fellow-cap-reached-taught.json",
  import.meta.url,
);
const INVALID_SPONSOR_ENROLLMENT_RATE_LIMITED_TAUGHT = new URL(
  "../fixtures/invalid/problem-sponsor-enrollment-rate-limited-taught.json",
  import.meta.url,
);
const INVALID_UNKNOWN_FORMAT_WITHOUT_ALLOWED = new URL(
  "../fixtures/invalid/problem-unknown-format-no-allowed.json",
  import.meta.url,
);
const INVALID_UNKNOWN_PROFILE_WITHOUT_ALLOWED = new URL(
  "../fixtures/invalid/problem-unknown-profile-no-allowed.json",
  import.meta.url,
);
const INVALID_BINDING_MISSING_UNTAUGHT = new URL(
  "../fixtures/invalid/problem-binding-missing-untaught.json",
  import.meta.url,
);
const INVALID_FELLOW_LIST_CURSOR_INVALID_UNTAUGHT = new URL(
  "../fixtures/invalid/problem-fellow-list-cursor-invalid-untaught.json",
  import.meta.url,
);
const INVALID_WORKSHOP_READ_BODY_INVALID_UNTAUGHT = new URL(
  "../fixtures/invalid/problem-workshop-read-body-invalid-untaught.json",
  import.meta.url,
);
const INVALID_WORKSHOP_NOT_FOUND_TAUGHT = new URL(
  "../fixtures/invalid/problem-workshop-not-found-taught.json",
  import.meta.url,
);
const INVALID_FELLOW_CREDENTIAL_CAP_REACHED_TAUGHT = new URL(
  "../fixtures/invalid/problem-fellow-credential-cap-reached-taught.json",
  import.meta.url,
);
const VALID_SESSION_CLOSE_ACTIONS_UNAVAILABLE = new URL(
  "../fixtures/valid/problem-session-close-actions-unavailable.json",
  import.meta.url,
);
const INVALID_SESSION_CLOSE_ACTIONS_UNAVAILABLE_UNTAUGHT = new URL(
  "../fixtures/invalid/problem-session-close-actions-unavailable-untaught.json",
  import.meta.url,
);
const VALID_PROMOTION_RATE_LIMITED = new URL(
  "../fixtures/valid/problem-promotion-rate-limited.json",
  import.meta.url,
);
const INVALID_PROMOTION_RATE_LIMITED_UNTAUGHT = new URL(
  "../fixtures/invalid/problem-promotion-rate-limited-untaught.json",
  import.meta.url,
);

const VALID_ADDITIONAL_PROBLEMS = [
  ["problem-unauthorized.json", "UNAUTHORIZED", 401, "opaque"],
  ["problem-auth-replay-store-unavailable.json", "AUTH_REPLAY_STORE_UNAVAILABLE", 503, "opaque"],
  ["problem-request-body-too-large.json", "REQUEST_BODY_TOO_LARGE", 413, "opaque"],
  ["problem-lifecycle-busy.json", "LIFECYCLE_BUSY", 429, "opaque"],
  ["problem-room-upgrade-required.json", "ROOM_UPGRADE_REQUIRED", 426, "opaque"],
  ["problem-room-capacity-reached.json", "ROOM_CAPACITY_REACHED", 429, "opaque"],
  ["problem-room-unavailable.json", "ROOM_UNAVAILABLE", 503, "opaque"],
  ["problem-operator-control-unavailable.json", "OPERATOR_CONTROL_UNAVAILABLE", 503, "opaque"],
  ["problem-fellow-cap-reached.json", "FELLOW_CAP_REACHED", 409, "opaque"],
  [
    "problem-projection-drift-not-repairable.json",
    "PROJECTION_DRIFT_NOT_REPAIRABLE",
    409,
    "opaque",
  ],
  ["problem-projection-repair-incomplete.json", "PROJECTION_REPAIR_INCOMPLETE", 409, "opaque"],
  [
    "problem-projection-log-integrity-failed.json",
    "PROJECTION_LOG_INTEGRITY_FAILED",
    409,
    "opaque",
  ],
  [
    "problem-projection-rebuild-unreplayable.json",
    "PROJECTION_REBUILD_UNREPLAYABLE",
    409,
    "opaque",
  ],
  [
    "problem-operator-fellow-cap-body-invalid.json",
    "OPERATOR_FELLOW_CAP_BODY_INVALID",
    422,
    "contract",
  ],
  [
    "problem-operator-fellow-cap-history-cursor-invalid.json",
    "OPERATOR_FELLOW_CAP_HISTORY_CURSOR_INVALID",
    422,
    "contract",
  ],
  [
    "problem-operator-fellow-cap-not-current.json",
    "OPERATOR_FELLOW_CAP_NOT_CURRENT",
    409,
    "opaque",
  ],
  ["problem-operator-auth-unavailable.json", "OPERATOR_AUTH_UNAVAILABLE", 503, "opaque"],
  [
    "problem-sponsor-enrollment-rate-limited.json",
    "SPONSOR_ENROLLMENT_RATE_LIMITED",
    429,
    "opaque",
  ],
  ["problem-route-not-found.json", "ROUTE_NOT_FOUND", 404, "opaque"],
  ["problem-schema-slice-not-found.json", "SCHEMA_SLICE_NOT_FOUND", 404, "contract"],
  ["problem-internal-error.json", "INTERNAL_ERROR", 500, "opaque"],
  ["problem-artifact-parts-missing.json", "ARTIFACT_PARTS_MISSING", 503, "contract"],
  ["problem-format-unavailable.json", "FORMAT_UNAVAILABLE", 500, "contract"],
  ["problem-enrollment-id-invalid.json", "ENROLLMENT_ID_INVALID", 422, "contract"],
  ["problem-enrollment-link-not-active.json", "ENROLLMENT_LINK_NOT_ACTIVE", 409, "contract"],
  ["problem-link-cancel-body-invalid.json", "LINK_CANCEL_BODY_INVALID", 422, "contract"],
  ["problem-device-code-body-invalid.json", "DEVICE_CODE_BODY_INVALID", 422, "contract"],
  ["problem-json-content-type-required.json", "JSON_CONTENT_TYPE_REQUIRED", 415, "contract"],
  ["problem-registration-body-invalid.json", "REGISTRATION_BODY_INVALID", 422, "contract"],
  ["problem-fellow-list-cursor-invalid.json", "FELLOW_LIST_CURSOR_INVALID", 422, "contract"],
  [
    "problem-sponsor-bootstrap-body-invalid.json",
    "SPONSOR_BOOTSTRAP_BODY_INVALID",
    422,
    "contract",
  ],
  ["problem-device-start-rate-limited.json", "DEVICE_START_RATE_LIMITED", 429, "opaque"],
  ["problem-fellow-claim-rate-limited.json", "FELLOW_CLAIM_RATE_LIMITED", 429, "opaque"],
  ["problem-unknown-format.json", "UNKNOWN_FORMAT", 400, "contract"],
  ["problem-unknown-profile.json", "UNKNOWN_PROFILE", 400, "contract"],
  ["problem-workshop-read-body-invalid.json", "WORKSHOP_READ_BODY_INVALID", 422, "contract"],
  ["problem-workshop-not-found.json", "WORKSHOP_NOT_FOUND", 404, "opaque"],
  ["problem-inbox-not-found.json", "INBOX_NOT_FOUND", 404, "opaque"],
  ["problem-fellow-credential-cap-reached.json", "FELLOW_CREDENTIAL_CAP_REACHED", 409, "opaque"],
  ["problem-session-open-body-invalid.json", "SESSION_OPEN_BODY_INVALID", 422, "contract"],
  ["problem-workshop-push-body-invalid.json", "WORKSHOP_PUSH_BODY_INVALID", 422, "contract"],
  ["problem-promote-body-invalid.json", "PROMOTE_BODY_INVALID", 422, "contract"],
  ["problem-session-close-body-invalid.json", "SESSION_CLOSE_BODY_INVALID", 422, "contract"],
  [
    "problem-session-heartbeat-body-invalid.json",
    "SESSION_HEARTBEAT_BODY_INVALID",
    422,
    "contract",
  ],
  ["problem-promotion-rate-limited.json", "PROMOTION_RATE_LIMITED", 429, "contract"],
  ["problem-reviewer-already-reviewed.json", "REVIEWER_ALREADY_REVIEWED", 409, "contract"],
  ["problem-statement-author-unknown.json", "STATEMENT_AUTHOR_UNKNOWN", 409, "contract"],
  ["problem-statement-unchanged.json", "STATEMENT_UNCHANGED", 422, "contract"],
  ["problem-workshop-version-conflict.json", "WORKSHOP_VERSION_CONFLICT", 409, "contract"],
  ["problem-workshop-cap-exceeded.json", "WORKSHOP_CAP_EXCEEDED", 422, "contract"],
] as const;

async function fixture(url: URL): Promise<unknown> {
  try {
    return JSON.parse(await Bun.file(url).text()) as unknown;
  } catch {
    throw new Error("synthetic problem fixture is not valid JSON");
  }
}

test("unavailable lossless formats teach recovery while internal errors stay opaque", async () => {
  const document = await fixture(
    new URL("../fixtures/valid/problem-format-unavailable.json", import.meta.url),
  );
  expect(ProblemDocumentSchema.safeParse(document).success).toBe(true);
  expect(ContractProblemSchema.safeParse(document).success).toBe(true);
  expect(OpaqueProblemSchema.safeParse(document).success).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse(
      await fixture(
        new URL("../fixtures/invalid/problem-format-unavailable-untaught.json", import.meta.url),
      ),
    ).success,
  ).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse({
      ...(document as object),
      type: `${PROBLEM_TYPE_PREFIX}INTERNAL_ERROR`,
      code: "INTERNAL_ERROR",
    }).success,
  ).toBe(false);
});

test("the MINT_BODY_INVALID refusal the Worker emits validates as a contract problem", async () => {
  const parsed = ProblemDocumentSchema.safeParse(await fixture(VALID_MINT_BODY_INVALID));
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  expect(parsed.data.code).toBe("MINT_BODY_INVALID");
  expect(parsed.data.type).toBe(`${PROBLEM_TYPE_PREFIX}MINT_BODY_INVALID`);
  expect(parsed.data.status).toBe(422);
});

test("malformed device lookup input teaches only the public body shape", async () => {
  const document = await fixture(VALID_DEVICE_LOOKUP_BODY_INVALID);
  const parsed = ProblemDocumentSchema.safeParse(document);
  expect(parsed.success).toBe(true);
  expect(ContractProblemSchema.safeParse(document).success).toBe(true);
  expect(OpaqueProblemSchema.safeParse(document).success).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse(await fixture(INVALID_DEVICE_LOOKUP_BODY_INVALID_UNTAUGHT))
      .success,
  ).toBe(false);
  if (!parsed.success) return;
  expect(parsed.data).toMatchObject({
    code: "DEVICE_LOOKUP_BODY_INVALID",
    status: 422,
    rule: "A5",
    schema: "https://a.asimposium.org/schemas/enrollment.v1.json",
    example: { user_code: "ABCD-2345" },
  });
});

test("mounted boundary, auth, and enrollment-id problems are in the closed contract", async () => {
  for (const [filename, code, status, transparency] of VALID_ADDITIONAL_PROBLEMS) {
    const document = await fixture(new URL(`../fixtures/valid/${filename}`, import.meta.url));
    const parsed = ProblemDocumentSchema.safeParse(document);
    expect(parsed.success, filename).toBe(true);
    if (!parsed.success) continue;
    expect(parsed.data.code, filename).toBe(code);
    expect(parsed.data.status, filename).toBe(status);
    expect(ContractProblemSchema.safeParse(document).success, filename).toBe(
      transparency === "contract",
    );
    expect(OpaqueProblemSchema.safeParse(document).success, filename).toBe(
      transparency === "opaque",
    );
  }
});

test("a contract refusal that teaches nothing is not a valid contract refusal", async () => {
  // Rule A5: a contract failure must hand back rule, schema, and an example.
  // Dropping them is the regression this fixture exists to fail on.
  expect(ProblemDocumentSchema.safeParse(await fixture(INVALID_UNTAUGHT)).success).toBe(false);
  expect(ContractProblemSchema.safeParse(await fixture(INVALID_UNTAUGHT)).success).toBe(false);
  expect(
    ContractProblemSchema.safeParse(await fixture(INVALID_FELLOW_LIST_CURSOR_INVALID_UNTAUGHT))
      .success,
  ).toBe(false);
  expect(
    ContractProblemSchema.safeParse(await fixture(INVALID_WORKSHOP_READ_BODY_INVALID_UNTAUGHT))
      .success,
  ).toBe(false);
  expect(
    ContractProblemSchema.safeParse(
      await fixture(INVALID_SESSION_CLOSE_ACTIONS_UNAVAILABLE_UNTAUGHT),
    ).success,
  ).toBe(false);
});

test("session close actions unavailable is a teaching contract refusal", async () => {
  const document = await fixture(VALID_SESSION_CLOSE_ACTIONS_UNAVAILABLE);
  const parsed = ProblemDocumentSchema.safeParse(document);
  expect(parsed.success).toBe(true);
  expect(ContractProblemSchema.safeParse(document).success).toBe(true);
  expect(OpaqueProblemSchema.safeParse(document).success).toBe(false);
  expect(CONTRACT_PROBLEM_CODES).toContain("SESSION_CLOSE_ACTIONS_UNAVAILABLE");
  expect(OPAQUE_PROBLEM_CODES).not.toContain("SESSION_CLOSE_ACTIONS_UNAVAILABLE" as never);
  if (!parsed.success) return;
  expect(parsed.data).toMatchObject({
    code: "SESSION_CLOSE_ACTIONS_UNAVAILABLE",
    status: 422,
    rule: "A5",
    schema: "https://a.asimposium.org/schemas/sessions.v1.json",
    example: {
      handback: "The next session should examine the boundary case.",
      promote: [],
      keep: [],
      discard: [],
    },
  });
});

test("promotion rate limit is a teaching contract refusal with retry and quota fields", async () => {
  const document = await fixture(VALID_PROMOTION_RATE_LIMITED);
  const parsed = ProblemDocumentSchema.safeParse(document);
  expect(parsed.success).toBe(true);
  expect(ContractProblemSchema.safeParse(document).success).toBe(true);
  expect(OpaqueProblemSchema.safeParse(document).success).toBe(false);
  expect(CONTRACT_PROBLEM_CODES).toContain("PROMOTION_RATE_LIMITED");
  expect(OPAQUE_PROBLEM_CODES).not.toContain("PROMOTION_RATE_LIMITED" as never);
  expect(
    ProblemDocumentSchema.safeParse(await fixture(INVALID_PROMOTION_RATE_LIMITED_UNTAUGHT)).success,
  ).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse(
      await fixture(
        new URL("../fixtures/invalid/problem-promotion-negative-limit.json", import.meta.url),
      ),
    ).success,
  ).toBe(false);
  if (!parsed.success) return;
  expect(parsed.data).toMatchObject({
    code: "PROMOTION_RATE_LIMITED",
    status: 429,
    rule: "A5",
    schema: "https://a.asimposium.org/schemas/sessions.v1.json",
    retry_after_seconds: 1800,
    limit: 0,
    remaining: 0,
    window_seconds: 3600,
  });
});

test("the credential cap refusal stays opaque and carries no credential material", async () => {
  const valid = (await fixture(
    new URL("../fixtures/valid/problem-fellow-credential-cap-reached.json", import.meta.url),
  )) as Record<string, unknown>;
  expect(ProblemDocumentSchema.safeParse(valid).success).toBe(true);
  expect(OpaqueProblemSchema.safeParse(valid).success).toBe(true);
  // The cap is a policy refusal, not a malformed request: there is no corrected
  // body to hand back, so the teaching triple is forbidden rather than optional.
  expect(ContractProblemSchema.safeParse(valid).success).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse(await fixture(INVALID_FELLOW_CREDENTIAL_CAP_REACHED_TAUGHT))
      .success,
  ).toBe(false);
  // A `type` that disagrees with `code` is one document lying about itself.
  expect(
    ProblemDocumentSchema.safeParse({
      ...valid,
      type: `${PROBLEM_TYPE_PREFIX}FELLOW_CAP_REACHED`,
    }).success,
  ).toBe(false);
  // The refusal names capacity, never a credential id, hash, count or expiry.
  const serialized = JSON.stringify(valid);
  for (const forbidden of ["credential_id", "token", "hash", "expires_at", "cred-"]) {
    expect(serialized.includes(forbidden), forbidden).toBe(false);
  }
});

test("workshop not-found refuses to become a sponsor-visibility oracle", async () => {
  const valid = await fixture(
    new URL("../fixtures/valid/problem-workshop-not-found.json", import.meta.url),
  );
  expect(ProblemDocumentSchema.safeParse(valid).success).toBe(true);
  expect(OpaqueProblemSchema.safeParse(valid).success).toBe(true);
  expect(ContractProblemSchema.safeParse(valid).success).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse(await fixture(INVALID_WORKSHOP_NOT_FOUND_TAUGHT)).success,
  ).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse({
      ...(valid as Record<string, unknown>),
      type: `${PROBLEM_TYPE_PREFIX}WORKSHOP_READ_BODY_INVALID`,
    }).success,
  ).toBe(false);
});

test("the device-start throttle is opaque and cannot carry teaching fields", async () => {
  const document = await fixture(
    new URL("../fixtures/valid/problem-device-start-rate-limited.json", import.meta.url),
  );
  expect(ProblemDocumentSchema.safeParse(document).success).toBe(true);
  expect(OpaqueProblemSchema.safeParse(document).success).toBe(true);
  expect(ContractProblemSchema.safeParse(document).success).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse(await fixture(INVALID_DEVICE_START_RATE_LIMITED_TAUGHT))
      .success,
  ).toBe(false);
});

test("the fellow-claim throttle is opaque and cannot carry teaching fields", async () => {
  const document = await fixture(
    new URL("../fixtures/valid/problem-fellow-claim-rate-limited.json", import.meta.url),
  );
  expect(ProblemDocumentSchema.safeParse(document).success).toBe(true);
  expect(OpaqueProblemSchema.safeParse(document).success).toBe(true);
  expect(ContractProblemSchema.safeParse(document).success).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse(await fixture(INVALID_FELLOW_CLAIM_RATE_LIMITED_TAUGHT))
      .success,
  ).toBe(false);
});

test("the sponsor Fellow cap is opaque and cannot carry teaching fields", async () => {
  const document = await fixture(
    new URL("../fixtures/valid/problem-fellow-cap-reached.json", import.meta.url),
  );
  expect(ProblemDocumentSchema.safeParse(document).success).toBe(true);
  expect(OpaqueProblemSchema.safeParse(document).success).toBe(true);
  expect(ContractProblemSchema.safeParse(document).success).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse(await fixture(INVALID_FELLOW_CAP_REACHED_TAUGHT)).success,
  ).toBe(false);
});

test("the sponsor enrollment budget is opaque and cannot carry teaching fields", async () => {
  const document = await fixture(
    new URL("../fixtures/valid/problem-sponsor-enrollment-rate-limited.json", import.meta.url),
  );
  expect(ProblemDocumentSchema.safeParse(document).success).toBe(true);
  expect(OpaqueProblemSchema.safeParse(document).success).toBe(true);
  expect(ContractProblemSchema.safeParse(document).success).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse(await fixture(INVALID_SPONSOR_ENROLLMENT_RATE_LIMITED_TAUGHT))
      .success,
  ).toBe(false);
});

test("the refusal code set is closed", async () => {
  expect(ProblemDocumentSchema.safeParse(await fixture(INVALID_UNKNOWN_CODE)).success).toBe(false);
  expect(ProblemCodeSchema.safeParse("MINT_BODY_NOT_A_REAL_CODE").success).toBe(false);
  expect(ProblemCodeSchema.safeParse("MINT_BODY_INVALID").success).toBe(true);
});

test("MINT_BODY_INVALID is a teaching code, not an opaque one", () => {
  expect(CONTRACT_PROBLEM_CODES).toContain("MINT_BODY_INVALID");
  expect(OPAQUE_PROBLEM_CODES).not.toContain("MINT_BODY_INVALID" as never);
  // The two classes must stay disjoint, or a code's transparency is ambiguous.
  const opaque = new Set<string>(OPAQUE_PROBLEM_CODES);
  expect(CONTRACT_PROBLEM_CODES.filter((code) => opaque.has(code))).toEqual([]);
});

test("UNKNOWN_FORMAT is a teaching code with a bounded allowed list", async () => {
  const document = await fixture(
    new URL("../fixtures/valid/problem-unknown-format.json", import.meta.url),
  );
  expect(ProblemDocumentSchema.safeParse(document).success).toBe(true);
  expect(CONTRACT_PROBLEM_CODES).toContain("UNKNOWN_FORMAT");
  expect(OPAQUE_PROBLEM_CODES).not.toContain("UNKNOWN_FORMAT" as never);
  expect(
    ProblemDocumentSchema.safeParse(await fixture(INVALID_UNKNOWN_FORMAT_WITHOUT_ALLOWED)).success,
  ).toBe(false);

  expect(
    ProblemDocumentSchema.safeParse({
      ...(document as Record<string, unknown>),
      allowed: [],
    }).success,
  ).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse({
      ...(document as Record<string, unknown>),
      allowed: undefined,
    }).success,
  ).toBe(false);

  const mintProblem = await fixture(VALID_MINT_BODY_INVALID);
  expect(
    ProblemDocumentSchema.safeParse({
      ...(mintProblem as Record<string, unknown>),
      allowed: ["json"],
    }).success,
  ).toBe(false);
});

test("UNKNOWN_PROFILE is a teaching code with a bounded allowed list", async () => {
  const document = await fixture(
    new URL("../fixtures/valid/problem-unknown-profile.json", import.meta.url),
  );
  expect(ProblemDocumentSchema.safeParse(document).success).toBe(true);
  expect(CONTRACT_PROBLEM_CODES).toContain("UNKNOWN_PROFILE");
  expect(OPAQUE_PROBLEM_CODES).not.toContain("UNKNOWN_PROFILE" as never);
  expect(
    ProblemDocumentSchema.safeParse(await fixture(INVALID_UNKNOWN_PROFILE_WITHOUT_ALLOWED)).success,
  ).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse({
      ...(document as Record<string, unknown>),
      allowed: [],
    }).success,
  ).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse({
      ...(document as Record<string, unknown>),
      allowed: Array.from({ length: 13 }, (_, index) => `profile-${index}`),
    }).success,
  ).toBe(false);
});

test("BINDING_MISSING is a teaching code with missing array and bindings map", async () => {
  const document = await fixture(
    new URL("../fixtures/valid/problem-binding-missing.json", import.meta.url),
  );
  expect(ProblemDocumentSchema.safeParse(document).success).toBe(true);
  expect(CONTRACT_PROBLEM_CODES).toContain("BINDING_MISSING");
  expect(OPAQUE_PROBLEM_CODES).not.toContain("BINDING_MISSING" as never);
  expect(
    ProblemDocumentSchema.safeParse(await fixture(INVALID_BINDING_MISSING_UNTAUGHT)).success,
  ).toBe(false);

  expect(
    ProblemDocumentSchema.safeParse({
      ...(document as Record<string, unknown>),
      missing: [],
    }).success,
  ).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse({
      ...(document as Record<string, unknown>),
      missing: undefined,
    }).success,
  ).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse({
      ...(document as Record<string, unknown>),
      bindings: {},
    }).success,
  ).toBe(true);
  expect(
    ProblemDocumentSchema.safeParse({
      ...(document as Record<string, unknown>),
      bindings: { DB: "unknown_state" },
    }).success,
  ).toBe(false);
  expect(
    ProblemDocumentSchema.safeParse({
      ...(document as Record<string, unknown>),
      bindings: undefined,
    }).success,
  ).toBe(false);
});

test("an opaque refusal may not acquire the teaching fields", async () => {
  const base = {
    type: `${PROBLEM_TYPE_PREFIX}ENROLLMENT_UNAVAILABLE`,
    title: "Enrollment is temporarily unavailable",
    status: 503,
    code: "ENROLLMENT_UNAVAILABLE",
    detail: "The enrollment service could not complete this request safely.",
    fix_hint: "Retry later with the same Idempotency-Key.",
  } as const;
  expect(OpaqueProblemSchema.safeParse(base).success).toBe(true);
  expect(
    OpaqueProblemSchema.safeParse({
      ...base,
      rule: "A5",
      schema: "https://a.asimposium.org/schemas/enrollment.v1.json",
      example: {},
    }).success,
  ).toBe(false);
  expect(
    OpaqueProblemSchema.safeParse(await fixture(INVALID_OPAQUE_WITH_TEACHING_FIELDS)).success,
  ).toBe(false);
});

test("credential and proposal-state refusals stay in the opaque class", () => {
  for (const code of [
    "FELLOW_LIFECYCLE_NOT_CURRENT",
    "FELLOW_TOKEN_INVALID",
    "FLOW_INVALID",
    "PAIRING_INVALID",
    "PROPOSAL_EXPIRED",
    "PROPOSAL_NOT_PENDING",
    "STEP_UP_REQUIRED",
    "WRONG_PRINCIPAL",
  ] as const) {
    const document = {
      type: `${PROBLEM_TYPE_PREFIX}${code}`,
      title: "Request cannot be accepted",
      status: code === "WRONG_PRINCIPAL" ? 403 : 400,
      code,
      detail: "The request was not accepted.",
      fix_hint: "Use a current credential or inspect the sponsor's pending proposal list.",
    };
    expect(OpaqueProblemSchema.safeParse(document).success, code).toBe(true);
    expect(ContractProblemSchema.safeParse(document).success, code).toBe(false);
  }
});

test("lifecycle body failures teach while lifecycle state remains opaque", () => {
  for (const code of [
    "CREDENTIAL_REVOKE_BODY_INVALID",
    "FELLOW_LIFECYCLE_BODY_INVALID",
    "SPONSOR_PANIC_BODY_INVALID",
  ] as const) {
    expect(CONTRACT_PROBLEM_CODES).toContain(code);
    expect(OPAQUE_PROBLEM_CODES).not.toContain(code as never);
  }
  for (const code of ["FELLOW_LIFECYCLE_NOT_CURRENT", "STEP_UP_REQUIRED"] as const) {
    expect(OPAQUE_PROBLEM_CODES).toContain(code);
    expect(CONTRACT_PROBLEM_CODES).not.toContain(code as never);
  }
});

test("`type` must be the errors URI for its own code", () => {
  const mismatched = {
    type: `${PROBLEM_TYPE_PREFIX}NAME_TAKEN`,
    title: "Sponsor mint body is invalid",
    status: 422,
    code: "MINT_BODY_INVALID",
    detail: "The signed JSON body does not match the enrollment mint contract.",
    fix_hint: "Send a strict JSON object with the requested scopes.",
    rule: "A5",
    schema: "https://a.asimposium.org/schemas/enrollment.v1.json",
    example: { requested_scopes: ["promote"] },
  };
  expect(ProblemDocumentSchema.safeParse(mismatched).success).toBe(false);
});

test("mounted session-write body errors are teaching contract refusals with the full A5 tuple", async () => {
  // ZDZ.9: each mounted authenticated session write emits a teaching refusal the
  // Worker's own responses must validate against. The tuple (code, rule, schema,
  // example) is discriminated exactly, so a route that drops the rule or example,
  // or reclassifies the code as opaque, reds here rather than at a downstream parse.
  const SESSIONS_SCHEMA = "https://a.asimposium.org/schemas/sessions.v1.json";
  const cases = [
    [
      "problem-session-open-body-invalid.json",
      "SESSION_OPEN_BODY_INVALID",
      { problem_id: "P-4DSP", intent: "prove" },
    ],
    [
      "problem-workshop-push-body-invalid.json",
      "WORKSHOP_PUSH_BODY_INVALID",
      {
        type: "claim-draft",
        title: "Orbit count under toggles",
        body_md: "Burnside average over the eight toggles…",
        relates_to: ["C-12"],
      },
    ],
    [
      "problem-promote-body-invalid.json",
      "PROMOTE_BODY_INVALID",
      {
        workshop_id: "W-4DSP-01JXYZ",
        kind: "conjecture",
        statement: "The orbit count is invariant under all eight toggles.",
        falsifier: "A toggle sequence that changes the orbit count.",
        relates_to: [],
      },
    ],
    [
      "problem-session-close-body-invalid.json",
      "SESSION_CLOSE_BODY_INVALID",
      {
        handback: "Next session should examine the boundary case.",
        promote: [],
        keep: [],
        discard: [],
      },
    ],
    ["problem-session-heartbeat-body-invalid.json", "SESSION_HEARTBEAT_BODY_INVALID", {}],
  ] as const;
  for (const [filename, code, example] of cases) {
    const document = await fixture(new URL(`../fixtures/valid/${filename}`, import.meta.url));
    const parsed = ProblemDocumentSchema.safeParse(document);
    expect(parsed.success, code).toBe(true);
    // Teaching, never opaque: a malformed write body has a corrected shape to hand back.
    expect(ContractProblemSchema.safeParse(document).success, code).toBe(true);
    expect(OpaqueProblemSchema.safeParse(document).success, code).toBe(false);
    expect(CONTRACT_PROBLEM_CODES, code).toContain(code);
    expect(OPAQUE_PROBLEM_CODES, code).not.toContain(code as never);
    if (!parsed.success) continue;
    expect(parsed.data, code).toMatchObject({
      code,
      status: 422,
      rule: "A5",
      schema: SESSIONS_SCHEMA,
      example,
    });
    // `type` must agree with `code`, or the document lies about itself.
    expect(parsed.data.type, code).toBe(`${PROBLEM_TYPE_PREFIX}${code}`);
    // An extra field is refused by the strict teaching schema.
    expect(
      ProblemDocumentSchema.safeParse({ ...(document as Record<string, unknown>), injected: "x" })
        .success,
      code,
    ).toBe(false);
  }
});

test("a mounted session-write refusal that omits its A5 rule is not a valid contract refusal", async () => {
  // The untaught twins carry code, schema and example but no rule: an incomplete
  // teaching tuple is exactly the regression these fixtures exist to fail on.
  for (const filename of [
    "problem-session-open-body-invalid-untaught.json",
    "problem-workshop-push-body-invalid-untaught.json",
    "problem-promote-body-invalid-untaught.json",
    "problem-session-close-body-invalid-untaught.json",
    "problem-session-heartbeat-body-invalid-untaught.json",
  ] as const) {
    const untaught = (await fixture(
      new URL(`../fixtures/invalid/${filename}`, import.meta.url),
    )) as Record<string, unknown>;
    expect(untaught.rule, filename).toBeUndefined();
    expect(ProblemDocumentSchema.safeParse(untaught).success, filename).toBe(false);
    expect(ContractProblemSchema.safeParse(untaught).success, filename).toBe(false);
  }
});

test("the four mounted session-write codes are unique, teaching, and in declared source order", () => {
  const sessionCodes = [
    "SESSION_OPEN_BODY_INVALID",
    "WORKSHOP_PUSH_BODY_INVALID",
    "PROMOTE_BODY_INVALID",
    "SESSION_CLOSE_BODY_INVALID",
  ] as const;
  for (const code of sessionCodes) {
    expect(CONTRACT_PROBLEM_CODES).toContain(code);
    expect(OPAQUE_PROBLEM_CODES).not.toContain(code as never);
  }
  // The whole closed vocabulary carries no duplicate code across the two classes.
  const all = [...CONTRACT_PROBLEM_CODES, ...OPAQUE_PROBLEM_CODES];
  expect(new Set(all).size).toBe(all.length);
  // The four sit as one contiguous block in exact session-lifecycle order, so an
  // omission or a reordering of any of them reds here.
  const firstIndex = CONTRACT_PROBLEM_CODES.indexOf(sessionCodes[0]);
  expect(firstIndex).toBeGreaterThanOrEqual(0);
  expect(sessionCodes.map((code) => CONTRACT_PROBLEM_CODES.indexOf(code))).toEqual([
    firstIndex,
    firstIndex + 1,
    firstIndex + 2,
    firstIndex + 3,
  ]);
});
