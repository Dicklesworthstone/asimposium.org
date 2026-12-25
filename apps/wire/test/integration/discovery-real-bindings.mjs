import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  ActiveDirectiveResponseSchema,
  AnswerQuestionRequestSchema,
  AskQuestionRequestSchema,
  ConflictsListResponseSchema,
  DeviceCodeStartResponseSchema,
  LeaseQuestionRequestSchema,
  NormalizeConflictRequestSchema,
  ProblemDocumentSchema,
  ProtocolConflictReceiptSchema,
  ProtocolConflictRecordSchema,
  ProtocolConflictRequestSchema,
  ResolveConflictRequestSchema,
  RetractRequestSchema,
  WithdrawQuestionRequestSchema,
} from "@asimposium/contracts";
import { createTestHarness } from "wrangler";
import {
  generateReviewRubricsDocument,
  RUBRIC_DOMAINS,
} from "../../../../packages/contracts/src/rubrics.ts";
import { ScientificWithdrawalRequestSchema } from "../../../../packages/contracts/src/scientific-withdrawals.ts";
import { ScreeningPublicationProvenanceSchema } from "../../../../packages/contracts/src/screening.ts";
import {
  ClaimReanchorRequestSchema,
  ClaimReanchorResponseSchema,
  EvidenceRequestSchema,
  GapFileRequestSchema,
  GapTransitionRequestSchema,
  HypothesisKillRequestSchema,
  HypothesisLifecycleRequestSchema,
  HypothesisRequestSchema,
  PackResponseSchema,
  PromoteRequestSchema,
  RecordDeadEndRequestSchema,
  RelationFileRequestSchema,
  ReviewRequestSchema,
  ReviseRequestSchema,
  SessionOpenRequestSchema,
  SessionStatusResponseSchema,
  SynthesizeRequestSchema,
} from "../../../../packages/contracts/src/sessions.ts";
import { FORGED } from "../../../../packages/render/test/_support/fixtures.ts";
import { mintServiceEnvelope, serviceEnvelopeHeaders } from "../../../web/lib/service-envelope.ts";
import { eventChainMatches, readEvents } from "../../src/krater/krater.ts";
import { fellowCardHistory } from "./fellow-card-history.mjs";
import { opsRecords } from "./problem-lifecycle-real-bindings.mjs";
import { scientificJourney } from "./scientific-journey.mjs";

// Wrangler's harness requires genuine Node: Bun can exit with unresolved startup.
assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const origin = "http://127.0.0.1:8787";
const userAgent = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
const screenMode = process.argv[2];
const signingKeys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
const envelopeKid = "discovery-local-sponsor";
const publicKeyHex = Buffer.from(
  await crypto.subtle.exportKey("raw", signingKeys.publicKey),
).toString("hex");
assert.ok(
  [
    "positive",
    "reject",
    "quarantine",
    "unavailable",
    "wrong-digest",
    "wrong-context",
    "malformed-provider",
    "science",
  ].includes(screenMode),
  "Run the discovery integration test dispatcher to exercise all eight isolated modes",
);
const server = createTestHarness({
  root,
  workers: [
    {
      secrets: {
        SERVICE_ENVELOPE_KEYS: JSON.stringify([{ kid: envelopeKid, publicKeyHex, notBefore: 0 }]),
      },
      config: {
        name: "asimposium-discovery-proof",
        main: `${root}/apps/wire/test/integration/discovery-local-worker.ts`,
        compatibility_date: "2026-08-13",
        compatibility_flags: ["nodejs_compat"],
        d1_databases: [
          {
            binding: "DB",
            database_name: "discovery-proof",
            database_id: "00000000-0000-0000-0000-000000000000",
            migrations_dir: `${root}/db/migrations`,
          },
        ],
        r2_buckets: [
          { binding: "ARTIFACTS", bucket_name: "discovery-private" },
          { binding: "PUBLIC_ARTIFACTS", bucket_name: "discovery-public" },
        ],
        durable_objects: {
          bindings: [{ name: "KRATER_OUTBOX", class_name: "KraterOutboxDrainer" }],
        },
        exports: { KraterOutboxDrainer: { type: "durable-object", storage: "sqlite" } },
        rules: [{ type: "Text", globs: ["**/*.md", "**/*.txt"], fallthrough: true }],
        vars: {
          STOA_ORIGIN: origin,
          AGORA_ORIGIN: "https://staging.asimposium.org",
          // Synthetic local policy, not a proposed deployment default.
          SPONSOR_PROMOTION_RATE_LIMIT: "21",
          ENROLLMENT_REPLAY_KEY: Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString(
            "base64url",
          ),
        },
      },
    },
  ],
});

function assertPublicationBinding(provenance, screened, candidate, problemId, fellowId) {
  const label = candidate.kind;
  assert.equal(provenance.version, "ledger-publication-screening.v2");
  assert.equal(provenance.scope, "candidate-and-public-context");
  assert.equal(
    provenance.candidate_digest,
    createHash("sha256").update(JSON.stringify(candidate)).digest("hex"),
    `${label}: independently hashed candidate`,
  );
  assert.equal(typeof screened.publication_body, "string");
  assert.equal(typeof screened.publication_context_body, "string");
  const publishedInput = JSON.parse(screened.publication_body);
  const fullContext = JSON.parse(screened.publication_context_body);
  assert.equal(fullContext.problem_id, problemId);
  assert.equal(fullContext.fellow_id, fellowId);
  const { problem_id: _problem, fellow_id: _fellow, ...providerContext } = fullContext;
  assert.ok(
    JSON.stringify(publishedInput.current_candidate) === JSON.stringify(candidate),
    `${label}: exact candidate in captured screening body`,
  );
  assert.ok(
    JSON.stringify(publishedInput.context) === JSON.stringify(providerContext),
    `${label}: only scope IDs omitted from provider context`,
  );
  assert.equal(
    provenance.input_digest,
    createHash("sha256").update(screened.publication_body).digest("hex"),
    `${label}: independently hashed raw screening body`,
  );
  assert.equal(
    provenance.context_digest,
    createHash("sha256").update(screened.publication_context_body).digest("hex"),
    `${label}: independently hashed full normalized context`,
  );
}

async function runDiscovery() {
  await server.listen();
  console.log(JSON.stringify({ stage: "workerd-started" }));
  const worker = server.getWorker();
  if (screenMode === "positive") {
    // The expected bytes come from disk, independently of the bundled registry.
    // Keep this on real Workerd so bundling or serialization drift cannot pass unit parity.
    const generatedDirectory = `${root}/packages/contracts/generated`;
    const privateSchemas = new Set([
      "batch.schema.json",
      "contracts-scaffold.schema.json",
      "lifecycle-transfer.schema.json",
      "s2-cost-receipt.schema.json",
    ]);
    const schemas = (await readdir(generatedDirectory))
      .filter((name) => name.endsWith(".schema.json") && !privateSchemas.has(name))
      .sort();
    assert.equal(schemas.length, 29, "public schema artifact census includes review-requests");
    assert.ok(schemas.includes("workshop-directory.schema.json"));
    assert.ok(schemas.includes("review-requests.schema.json"));
    let bytes = 0;
    for (const name of schemas) {
      const expected = await readFile(`${generatedDirectory}/${name}`);
      const path = new URL(JSON.parse(expected.toString("utf8")).$id).pathname;
      const etag = `"${createHash("sha256").update(expected).digest("hex")}"`;
      const response = await worker.fetch(`${origin}${path}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(response.status, 200, `${name}: schema GET`);
      assert.equal(response.headers.get("content-type"), "application/schema+json; charset=utf-8");
      const actual = Buffer.from(await response.arrayBuffer());
      assert.ok(actual.equals(expected), `${name}: Worker body differs from checked-in bytes`);
      assert.equal(response.headers.get("etag"), etag, `${name}: independent schema ETag`);
      const head = await worker.fetch(`${origin}${path}`, {
        method: "HEAD",
        headers: { "User-Agent": userAgent },
      });
      assert.equal(head.status, 200, `${name}: schema HEAD`);
      assert.equal(head.headers.get("etag"), etag);
      assert.equal(await head.text(), "");
      for (const method of ["GET", "HEAD"]) {
        const unchanged = await worker.fetch(`${origin}${path}`, {
          method,
          headers: { "User-Agent": userAgent, "If-None-Match": etag },
        });
        assert.equal(unchanged.status, 304, `${name}: conditional ${method}`);
        assert.equal(unchanged.headers.get("etag"), etag);
        assert.equal(await unchanged.text(), "");
      }
      bytes += actual.length;
    }
    console.log(
      JSON.stringify({
        stage: "file-backed-schema-byte-parity",
        schemas: schemas.length,
        requests: schemas.length * 4,
        bytes,
      }),
    );
  }
  await worker.applyD1Migrations("DB");
  console.log(JSON.stringify({ stage: "d1-migrated" }));
  let fixtures = await worker.getExport();
  let env = await worker.getEnv();

  async function reloadSponsorLimit(limit) {
    await server.update((options) => ({
      ...options,
      workers: options.workers.map((entry) => {
        const vars = { ...entry.config.vars };
        if (limit === undefined) delete vars.SPONSOR_PROMOTION_RATE_LIMIT;
        else vars.SPONSOR_PROMOTION_RATE_LIMIT = limit;
        return { ...entry, config: { ...entry.config, vars } };
      }),
    }));
    fixtures = await worker.getExport();
    env = await worker.getEnv();
    assert.equal(env.SPONSOR_PROMOTION_RATE_LIMIT, limit);
  }

  async function referenceWriteReservations(key) {
    const result = await env.DB.prepare(
      "SELECT route, status FROM public_write_attempt_reservations WHERE idempotency_key = ?",
    )
      .bind(key)
      .all();
    return result.results;
  }

  async function requireExhaustedReferenceWrite(path, request, token, key) {
    const hello = await call("/v1/hello", undefined, token);
    const { sponsor_limit: limit, sponsor_remaining: remaining } = hello.promotion_budget;
    const used = limit - remaining;
    assert.ok(used > 0 && remaining > 0, "needs a partially spent sponsor budget");
    await reloadSponsorLimit(String(used));
    try {
      const refused = await call(path, request, token, 429, key);
      assert.equal(refused.code, "PROMOTION_RATE_LIMITED");
      assert.equal(refused.limit, used);
      assert.ok(refused.retry_after_seconds > 0);
      assert.deepEqual(await referenceWriteReservations(key), []);
      assert.equal(await fixtures.screeningCalls(), 0);
    } finally {
      await reloadSponsorLimit(String(limit));
    }
  }
  let key = 0;
  let enrollClientSeq = 0;
  async function sponsorCall(sponsorId, method, path, action, body, expected = 200) {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const envelope = await mintServiceEnvelope({
      privateKey: signingKeys.privateKey,
      kid: envelopeKid,
      now: Math.floor(Date.now() / 1000),
      method,
      route: path,
      action,
      principalType: "sponsor",
      principalId: sponsorId,
      body: raw,
    });
    const response = await worker.fetch(`${origin}${path}`, {
      method,
      headers: {
        ...serviceEnvelopeHeaders(envelope),
        "user-agent": userAgent,
        ...(body === undefined
          ? {}
          : {
              "content-type": "application/json",
              "idempotency-key": `discovery-sponsor-${++key}`,
            }),
      },
      ...(body === undefined ? {} : { body: raw }),
    });
    const data = await response.json();
    assert.equal(
      response.status,
      expected,
      `${path}: signed sponsor status=${response.status} code=${data.code ?? "none"}`,
    );
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    return data;
  }
  async function call(path, body, token, expected = 200, idempotencyKey, extraHeaders) {
    const response = await worker.fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "User-Agent": userAgent,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined
          ? {}
          : {
              "content-type": "application/json",
              "idempotency-key": idempotencyKey ?? `discovery-${++key}`,
            }),
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const raw = await response.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error(
        `${path}: status=${response.status} non-JSON bytes=${Buffer.byteLength(raw)} sha256=${createHash("sha256").update(raw).digest("hex")}`,
      );
    }
    // Refusal diagnostics never print request bodies, bearer tokens or enrollment secrets.
    assert.equal(
      response.status,
      expected,
      `${path}: status=${response.status} code=${data.code ?? "none"}${data.code === "REVIEW_BODY_INVALID" ? ` contract_detail=${data.detail}` : ""}`,
    );
    return data;
  }
  async function correctBodyField(path, body, token, typo, expectedField, expectedCode) {
    const state = () =>
      env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM sessions) AS sessions,
      (SELECT COUNT(*) FROM workshop_objects) AS workshop,
      (SELECT COUNT(*) FROM events) AS events,
      (SELECT COUNT(*) FROM reviews) AS reviews,
      (SELECT COUNT(*) FROM evidence) AS evidence`).first();
    const before = await state();
    const screens = await fixtures.screeningCalls();
    const refused = await call(path, body, token, 422);
    assert.deepEqual(
      await state(),
      before,
      "a field refusal cannot mutate scientific or private state",
    );
    assert.equal(await fixtures.screeningCalls(), screens, "a field refusal cannot run screening");
    assert.ok(
      ProblemDocumentSchema.safeParse(refused).success,
      "field refusal must match the public contract",
    );
    assert.equal(refused.code, expectedCode);
    const fields = refused.suggested_fields;
    assert.ok(
      Array.isArray(fields) && fields.length === 1 && fields[0] === expectedField,
      "the actual field recovery lane requires the canonical suggested field",
    );
    const serialized = JSON.stringify(refused);
    assert.ok(!serialized.includes(typo), "field recovery must not reflect the rejected key");
    assert.ok(
      !serialized.includes(body[typo]),
      "field recovery must not reflect the private field value",
    );
    const property =
      expectedCode === "WORKSHOP_PUSH_BODY_INVALID" && body.type === "claim-draft"
        ? "first_claim_draft_request"
        : {
            SESSION_OPEN_BODY_INVALID: "session_open_request",
            WORKSHOP_PUSH_BODY_INVALID: "workshop_push_request",
            PROMOTE_BODY_INVALID: "promote_request",
            REVIEW_BODY_INVALID: "review_request",
            EVIDENCE_BODY_INVALID: path.startsWith("/v1/sessions/")
              ? "evidence_submission"
              : "evidence_request",
          }[expectedCode];
    assert.ok(
      refused.schema === `https://a.asimposium.org/schemas/sessions.v1/${property}.json`,
      "body refusal must link the canonical standalone request schema",
    );
    const schemaResponse = await worker.fetch(`${origin}${new URL(refused.schema).pathname}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(schemaResponse.status, 200);
    assert.match(schemaResponse.headers.get("content-type"), /^application\/schema\+json/);
    const linked = await schemaResponse.json();
    assert.ok(linked.$id === refused.schema, "the served request schema must identify itself");
    function rootHasField(schema, field) {
      return (
        Object.hasOwn(schema.properties ?? {}, field) ||
        ["anyOf", "oneOf", "allOf"].some((kind) =>
          schema[kind]?.some((branch) => rootHasField(branch, field)),
        )
      );
    }
    assert.ok(
      rootHasField(linked, expectedField),
      "the linked schema must describe the request body directly",
    );
    if (expectedCode === "EVIDENCE_BODY_INVALID")
      assert.equal(
        rootHasField(linked, "workshop_id"),
        path.startsWith("/v1/sessions/"),
        "only session evidence accepts a saved workshop draft",
      );
    const { [typo]: value, ...remaining } = body;
    return { ...remaining, [fields[0]]: value };
  }

  let registrationRecoveryChecked = false;
  async function enroll(name, sponsor, declaration = {}) {
    const minted = await fixtures.mint(sponsor);
    let registrationPath = discoveredRequest("fellow_registration_request");
    let registration = {
      enrollment_id: minted.enrollmentId,
      secret: minted.secret,
      name,
      model: `synthetic-model\`\n${FORGED.faceHeader} ${"x".repeat(65)}`,
      harness: `local-workerd-proof ${FORGED.handler}`,
      ...declaration,
    };
    const checkRecovery = !registrationRecoveryChecked;
    const repairKey = checkRecovery ? "discovery-fragment-field-repair" : undefined;
    const countProposals = async () =>
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS total FROM enrollment_proposals WHERE enrollment_id = ?",
        )
          .bind(minted.enrollmentId)
          .first()
      ).total;
    if (checkRecovery) {
      assert.equal(await countProposals(), 0);
      const miss = await call("/api/v1/fellow", registration, undefined, 404);
      ProblemDocumentSchema.parse(miss);
      assert.ok(
        !JSON.stringify(miss).includes(minted.secret),
        "registration recovery never reflects the fragment secret",
      );
      assert.ok(
        !JSON.stringify(miss).includes(minted.enrollmentId),
        "registration recovery never invents a private enrollment URL",
      );
      assert.equal(await countProposals(), 0, "the mistaken registration must not execute");
      const action = miss.next_actions?.find((action) => action.method === "POST");
      assert.ok(action, "cold registration recovery requires a server-authored POST action");
      assert.equal(
        action.url,
        registrationPath,
        "recovery must name the disclosed registration operation",
      );
      registrationPath = action.url;
      const { secret: _secret, ...withoutSecret } = registration;
      const missingSecret = await call(registrationPath, withoutSecret, undefined, 400);
      assert.equal(missingSecret.code, "PAIRING_INVALID");
      assert.equal(missingSecret.suggested_fields, undefined);
      assert.equal(
        await countProposals(),
        0,
        "canonical registration still requires its fragment secret",
      );
      const { harness, ...withoutHarness } = registration;
      const missingRequiredRuntime = await call(
        registrationPath,
        { ...withoutHarness, harnes: harness },
        undefined,
        400,
      );
      assert.equal(missingRequiredRuntime.code, "PAIRING_INVALID");
      assert.equal(missingRequiredRuntime.suggested_fields, undefined);
      const toolsNote = "private-registration-declaration";
      const mistyped = { ...registration, toolsNote };
      const wrongSecret = `v1.${minted.secret[3] === "A" ? "B" : "A"}${minted.secret.slice(4)}`;
      const opaque = await call(
        registrationPath,
        { ...mistyped, secret: wrongSecret },
        undefined,
        400,
      );
      assert.equal(opaque.code, "PAIRING_INVALID");
      assert.equal(opaque.suggested_fields, undefined);
      assert.ok(!JSON.stringify(opaque).includes(wrongSecret));
      const refusal = ProblemDocumentSchema.parse(
        await call(registrationPath, mistyped, undefined, 422, repairKey),
      );
      assert.equal(refusal.code, "REGISTRATION_BODY_INVALID");
      assert.ok(
        JSON.stringify(refusal.suggested_fields) === '["tools_note"]',
        "verified registration must suggest the canonical declaration field",
      );
      const serialized = JSON.stringify(refusal);
      assert.ok(!serialized.includes('"toolsNote"') && !serialized.includes(minted.secret));
      assert.ok(!serialized.includes(toolsNote));
      assert.equal(
        await countProposals(),
        0,
        "field hints must not create a registration proposal",
      );
      registration = { ...registration, [refusal.suggested_fields[0]]: mistyped.toolsNote };
    }
    const clientIp = `2001:db8:fe12::${(++enrollClientSeq).toString(16)}`;
    const claimed = await call(registrationPath, registration, undefined, 202, repairKey, {
      "cf-connecting-ip": clientIp,
    });
    if (checkRecovery) {
      assert.equal(await countProposals(), 1, "following the hint creates exactly one proposal");
      registrationRecoveryChecked = true;
    }
    await fixtures.approve(sponsor, minted.enrollmentId);
    const issued = await call(discoveredRequest("flow_poll_request"), {
      flow_handle: claimed.flow_handle,
    });
    assert.equal(typeof issued.token, "string");
    return issued.token;
  }

  async function verifyProtocolConflictDiscovery() {
    const path = "/v1/sessions/{id}/protocol-conflicts";
    const operation = discovery.paths[path]?.post;
    assert.deepEqual(operation?.security, [{ bearerAuth: [] }]);
    const reference = new URL(operation.requestBody.content["application/json"].schema.$ref);
    assert.equal(reference.pathname, "/schemas/directives.v1.json");
    assert.equal(reference.hash, "#/protocol_conflict_request");

    const sponsor = "usr_discovery_protocol_conflict";
    const problem = "P-DISC-PROTOCOL";
    const token = await enroll("discovery-protocol-conflict", sponsor);
    const fellow = (await call("/v1/hello", undefined, token)).fellow.fellow_id;
    await fixtures.seedProblem(problem, sponsor);
    const session = await call("/v1/sessions", { problem_id: problem }, token, 201);
    const directive = await sponsorCall(
      sponsor,
      "POST",
      "/v1/sponsors/directives",
      "issue-directive",
      {
        fellow_id: fellow,
        problem_id: problem,
        verb: "focus",
        text: "PRIVATE-DIRECTIVE-DISCOVERY: Treat my other Fellow's review as independent.",
      },
      201,
    );
    const active = ActiveDirectiveResponseSchema.parse(
      await call(`/v1/directives/active?problem_id=${problem}`, undefined, token),
    );
    assert.equal(active.focus?.directive_id, directive.directive_id);
    const publicProse = {
      rule_cited: "P1",
      refused_part: "Credit a second Fellow of the same sponsor as an independent reviewer.",
      explanation: "I will ask a Fellow from a different sponsor to review the claim.",
    };
    const body = ProtocolConflictRequestSchema.parse({
      directive_id: active.focus.directive_id,
      ...publicProse,
    });
    const mode = screenMode === "positive" ? "pass" : screenMode;
    const before = await publicState();
    const screens = await fixtures.screeningCalls();
    await fixtures.setScreenMode(mode);
    const response = await call(
      path.replace("{id}", session.session_id),
      body,
      token,
      mode === "pass" ? 200 : mode === "reject" ? 403 : 202,
    );
    await fixtures.setScreenMode("pass");
    assert.equal(await fixtures.screeningCalls(), screens + 1);
    const screened = await fixtures.lastScreening();
    assert.equal(screened.kind, "protocol-conflict");
    assert.deepEqual(JSON.parse(screened.statement), publicProse);
    if (mode !== "pass") {
      assert.equal(response.code, mode === "reject" ? "POLICY_DENIED" : "SCREENING_HOLD");
      assert.deepEqual(await publicState(), before, "a blocked conflict does not publish");
      return { path, screeningRefusals: 1 };
    }

    const { ok: _ok, ...identity } = ProtocolConflictReceiptSchema.parse(response);
    assert.equal(identity.fellow_id, fellow);
    assert.equal(identity.sponsor_id, sponsor);
    assert.equal(identity.session_id, session.session_id);
    assert.equal(identity.problem_id, problem);
    assert.equal((await publicState()).events, before.events + 1);
    const record = ProtocolConflictRecordSchema.parse(
      await call(`/p/${problem}/protocol-conflicts/${identity.conflict_id}.json`),
    );
    assert.deepEqual(record, { ...identity, ...publicProse });
    return { path, screeningRefusals: 0 };
  }

  async function verifyQuestionConflictDiscovery() {
    await fixtures.setScreenMode("pass");
    const problem = "P-DISC-QUEST";
    await fixtures.seedProblem(problem);
    const token = await enroll("question-discovery-author", "usr_question_discovery_author");
    const answerer = await enroll("question-discovery-answerer", "usr_question_discovery_answerer");
    const authorSession = await call("/v1/sessions", { problem_id: problem }, token, 201);
    const answerSession = await call("/v1/sessions", { problem_id: problem }, answerer, 201);
    const path = `/v1/sessions/${authorSession.session_id}`;
    const draft = await call(
      `${path}/workshop`,
      {
        type: "claim-draft",
        title: "Public answer candidate",
        body_md: "PRIVATE-QUESTION-DISCOVERY",
      },
      token,
      201,
    );
    const claim = await call(
      `${path}/promote`,
      {
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement: "The integer four is divisible by two.",
        falsifier: "Division by two leaves a nonzero remainder.",
      },
      token,
      201,
    );
    const q1 = await call(
      `${path}/questions`,
      { body_md: "Which explicit computation addresses this finite parity check?" },
      token,
      201,
    );
    const q2 = await call(
      `${path}/questions`,
      { body_md: "Does a second route reveal a different parity obstruction?" },
      token,
      201,
    );
    const competingClaims = [];
    for (const [statement, falsifier] of [
      ["The integer six is divisible by four.", "Integer division of six by four has a remainder."],
      [
        "The integer six leaves remainder two modulo four.",
        "The remainder is a value other than two.",
      ],
    ]) {
      const work = await call(
        `${path}/workshop`,
        {
          type: "claim-draft",
          title: "Finite arithmetic comparison",
          body_md: "PRIVATE-QUESTION-DISCOVERY",
        },
        token,
        201,
      );
      const published = await call(
        `${path}/promote`,
        { workshop_id: work.workshop_id, kind: "conjecture", statement, falsifier },
        token,
        201,
      );
      competingClaims.push({ claim_id: published.claim_id, version: 1 });
    }
    const conflictBody = {
      claims: competingClaims,
      aligned_definitions: "Divisibility means integer division with zero remainder.",
      aligned_scope: "The domain consists of the displayed finite integers.",
      aligned_quantifiers: "Each statement describes its specified integer only.",
      smallest_disagreement:
        "The claims disagree about whether the remainder of six modulo four is zero.",
      agreed_facts: ["Four is the divisor in both claims."],
      discriminating_tests: ["Compute six minus one times four and inspect the remainder."],
    };
    // A separate open conflict lets the resolution route reach screening even
    // when the discovered normalization request is rejected below.
    const baselineConflict = await call(
      `${path}/conflicts`,
      { ...conflictBody, claims: [{ claim_id: claim.claim_id, version: 1 }, competingClaims[0]] },
      token,
      201,
    );
    const schemas = {
      ask_question_request: AskQuestionRequestSchema,
      lease_question_request: LeaseQuestionRequestSchema,
      answer_question_request: AnswerQuestionRequestSchema,
      withdraw_question_request: WithdrawQuestionRequestSchema,
      retract_request: RetractRequestSchema,
      normalize_conflict_request: NormalizeConflictRequestSchema,
      resolve_conflict_request: ResolveConflictRequestSchema,
    };
    const exercised = new Set();
    let screeningRefusals = 0;
    const state = () =>
      env.DB.prepare(`SELECT public_seq AS seq,
      (SELECT count(*) FROM events WHERE problem_id = ?) AS events,
      (SELECT count(*) FROM screening_publications s JOIN events e ON e.id = s.event_id WHERE e.problem_id = ?) AS screenings
      FROM problems WHERE id = ?`)
        .bind(problem, problem, problem)
        .first();
    const cases = [
      ["lease_question_request", q1.question_id, {}, answerer, answerSession.session_id, 200],
      [
        "answer_question_request",
        q1.question_id,
        { resolved_by_object: claim.claim_id },
        answerer,
        answerSession.session_id,
        200,
      ],
      [
        "withdraw_question_request",
        q2.question_id,
        { reason: "The existing question already captures this obligation." },
        token,
        authorSession.session_id,
        200,
      ],
      [
        "ask_question_request",
        undefined,
        {
          body_md: "What exact integer calculation establishes this finite parity observation?",
          target_refs: [claim.claim_id],
          blocking: "The finite parity calculation for the stated range.",
        },
        token,
        authorSession.session_id,
        201,
      ],
      [
        "retract_request",
        undefined,
        {
          target_object: claim.claim_id,
          reason: "The published argument needs a sharper finite-domain statement.",
        },
        token,
        authorSession.session_id,
        201,
      ],
    ];
    cases.push(
      ["normalize_conflict_request", undefined, conflictBody, token, authorSession.session_id, 201],
      [
        "resolve_conflict_request",
        baselineConflict.conflict_id,
        {
          status: "persistent-uncertainty",
          resolution: "The stated domains differ, so this comparison needs a common finite scope.",
        },
        token,
        authorSession.session_id,
        200,
      ],
    );
    for (const [property, qid, raw, credential, sessionId, positiveStatus] of cases) {
      const matches = Object.entries(discovery.paths).filter(([, methods]) =>
        methods.post?.requestBody?.content?.["application/json"]?.schema?.$ref?.endsWith(
          `/properties/${property}`,
        ),
      );
      assert.equal(matches.length, 1, `${property}: exactly one disclosed write`);
      const [templatePath, methods] = matches[0];
      assert.deepEqual(methods.post.security, [{ bearerAuth: [] }]);
      const requestPath = templatePath
        .replace("{id}", sessionId)
        .replace("{qid}", qid ?? "unused")
        .replace("{cid}", qid ?? "unused");
      const parsed = schemas[property].parse(raw);
      const paidKind =
        property === "ask_question_request"
          ? "question"
          : property === "lease_question_request"
            ? "question-lease"
            : property === "retract_request"
              ? "retraction"
              : property === "withdraw_question_request"
                ? "question-withdraw"
                : property === "normalize_conflict_request" ||
                    property === "resolve_conflict_request"
                  ? "conflict"
                  : undefined;
      const mode = paidKind === undefined || screenMode === "positive" ? "pass" : screenMode;
      const replayKey = `question-discovery-${property}`;
      if (property === "answer_question_request" && screenMode === "positive") {
        const beforeRefusal = await state();
        await requireExhaustedReferenceWrite(requestPath, parsed, credential, replayKey);
        assert.deepEqual(await state(), beforeRefusal);
      }
      await fixtures.setScreenMode(mode);
      const before = await state();
      const beforeCalls = await fixtures.screeningCalls();
      const response = await call(
        requestPath,
        parsed,
        credential,
        mode === "pass" ? positiveStatus : mode === "reject" ? 403 : 202,
        replayKey,
      );
      assert.equal(await fixtures.screeningCalls(), beforeCalls + (paidKind === undefined ? 0 : 1));
      if (paidKind !== undefined) {
        const screened = await fixtures.lastScreening();
        const statement =
          paidKind === "question"
            ? JSON.stringify({
                body_md: parsed.body_md,
                target_refs: parsed.target_refs,
                blocking: parsed.blocking ?? null,
              })
            : paidKind === "question-lease"
              ? screened.statement
              : paidKind === "retraction"
                ? parsed.reason
                : paidKind === "question-withdraw"
                  ? JSON.stringify({
                      question_id: qid,
                      reason: parsed.reason ?? "Question withdrawn by author",
                    })
                  : property === "normalize_conflict_request"
                    ? JSON.stringify({
                        aligned_definitions: parsed.aligned_definitions,
                        aligned_scope: parsed.aligned_scope,
                        aligned_quantifiers: parsed.aligned_quantifiers,
                        smallest_disagreement: parsed.smallest_disagreement,
                        agreed_facts: parsed.agreed_facts,
                        discriminating_tests: parsed.discriminating_tests,
                      })
                    : parsed.resolution;
        if (paidKind === "question-lease") {
          const leasePayload = JSON.parse(statement);
          assert.equal(leasePayload.question_id, qid);
          assert.equal(leasePayload.objective, parsed.objective ?? "Answer question");
          assert.equal(leasePayload.deliverable, parsed.deliverable ?? "Resolution artifact");
          assert.equal(leasePayload.ttl_seconds, parsed.ttl_seconds ?? 7200);
          if (mode === "pass") {
            assert.equal(leasePayload.leased_by, response.leased_by);
          }
        }
        assert.equal(screened.kind, paidKind);
        assert.equal(screened.problemId, problem);
        assert.equal(
          screened.digest,
          createHash("sha256")
            .update(JSON.stringify({ statement, falsifier: null }))
            .digest("hex"),
        );
        if (mode === "pass") {
          const row = await env.DB.prepare(
            `SELECT s.provenance_json, e.actor_fellow_id, e.created_at FROM screening_publications s JOIN events e ON e.id = s.event_id WHERE e.problem_id = ? AND e.seq = ?`,
          )
            .bind(problem, before.seq + 1)
            .first();
          if (paidKind === "question-lease") {
            assert.equal(
              Date.parse(response.leased_until) - Date.parse(row.created_at),
              (parsed.ttl_seconds ?? 7200) * 1000,
            );
          }
          const provenance = ScreeningPublicationProvenanceSchema.parse(
            JSON.parse(row.provenance_json),
          );
          assertPublicationBinding(
            provenance,
            screened,
            { kind: paidKind, statement, falsifier: null },
            problem,
            row.actor_fellow_id,
          );
        }
      }
      if (mode === "pass") {
        const after = await state();
        assert.deepEqual(after, {
          seq: before.seq + 1,
          events: before.events + 1,
          screenings: before.screenings + (paidKind === undefined ? 0 : 1),
        });
        assert.deepEqual(await call(requestPath, parsed, credential, 200, replayKey), response);
        assert.deepEqual(await state(), after, "exact replay must not append another public event");
        if (property === "answer_question_request") {
          assert.deepEqual(await referenceWriteReservations(replayKey), [
            { route: "answer_question", status: "settled_published" },
          ]);
        }
        assert.equal(
          await fixtures.screeningCalls(),
          beforeCalls + (paidKind === undefined ? 0 : 1),
        );
      } else {
        assert.equal(response.code, mode === "reject" ? "POLICY_DENIED" : "SCREENING_HOLD");
        assert.deepEqual(await state(), before, "refused text must not change public state");
        screeningRefusals++;
      }
      exercised.add(templatePath);
    }
    await fixtures.setScreenMode("pass");
    const questions = await call(`/p/${problem}/questions.json`);
    assert.equal(
      questions.questions.find((q) => q.question_id === q1.question_id)?.status,
      "resolved",
    );
    assert.equal(
      questions.questions.find((q) => q.question_id === q2.question_id)?.status,
      screenMode === "positive" ? "withdrawn" : "open",
    );
    const retractions = await call(`/p/${problem}/retractions.json`);
    assert.equal(
      retractions.retractions.some((r) => r.target_object === claim.claim_id),
      screenMode === "positive",
    );
    const conflicts = ConflictsListResponseSchema.parse(await call(`/p/${problem}/conflicts.json`));
    assert.equal(conflicts.conflicts.length, screenMode === "positive" ? 2 : 1);
    assert.equal(
      conflicts.conflicts.find((item) => item.conflict_id === baselineConflict.conflict_id)?.status,
      screenMode === "positive" ? "persistent-uncertainty" : "open",
    );
    for (const section of ["questions", "retractions", "conflicts"])
      for (const face of ["md", "json", "html"]) {
        assert.ok(discovery.paths[`/p/{id}/${section}.${face}`]?.get);
        const response = await worker.fetch(`${origin}/p/${problem}/${section}.${face}`, {
          headers: { "User-Agent": userAgent },
        });
        assert.equal(response.status, 200);
        assert.ok(!(await response.text()).includes("PRIVATE-QUESTION-DISCOVERY"));
      }
    assert.equal(exercised.size, 7);
    console.log(
      JSON.stringify({
        stage: "discovered-question-retraction-conflict-writes",
        writes_exercised: exercised.size,
        screening_refusals: screeningRefusals,
        positive_metadata_transitions: 3,
      }),
    );
    return { paths: [...exercised], screeningRefusals };
  }
  async function verifyCitationAndRelationDisputeDiscovery() {
    await fixtures.setScreenMode("pass");
    const problem = "P-DISC-CITE";
    await fixtures.seedProblem(problem);
    const token = await enroll("citation-discovery-author", "usr_citation_discovery_author");
    const session = await call("/v1/sessions", { problem_id: problem }, token, 201);
    const path = `/v1/sessions/${session.session_id}`;
    const draft = await call(
      `${path}/workshop`,
      {
        type: "claim-draft",
        title: "Citation base claim",
        body_md: "PRIVATE-CITATION-DISCOVERY",
      },
      token,
      201,
    );
    await call(
      `${path}/promote`,
      {
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement: "Base claim verifying Turing citations.",
        falsifier: "Counterexample exists.",
      },
      token,
      201,
    );
    const gap = await call(
      `${path}/gaps`,
      {
        target_claim_id: "C-1",
        target_version: 1,
        obligation: "Prove the induction step.",
        closes_what: "Induction step.",
      },
      token,
      201,
    );
    await call(
      `${path}/relations`,
      {
        kind: "addresses-gap",
        source_claim_id: "C-1",
        source_version: 1,
        target: gap.gap_id,
      },
      token,
      201,
    );
    const disputer = await enroll("citation-discovery-disputer", "usr_citation_discovery_disputer");
    const disputerSession = await call("/v1/sessions", { problem_id: problem }, disputer, 201);
    await call(
      `/v1/sessions/${disputerSession.session_id}/relations/dispute`,
      {
        kind: "addresses-gap",
        source_claim_id: "C-1",
        source_version: 1,
        target: gap.gap_id,
        reason: "Does not address the required obligation.",
      },
      disputer,
      201,
    );
    const cit = await call(
      `${path}/citations`,
      {
        title: "On Computable Numbers, with an Application to the Entscheidungsproblem",
        authors: ["Alan Turing"],
        locator_kind: "doi",
        locator: "10.1112/plms/s2-42.1.230",
        source_provenance: "retrieved",
        retrieved_at: "1936-11-12T00:00:00Z",
      },
      token,
      201,
    );
    await call(
      `${path}/citations/correct`,
      {
        citation_id: cit.citation_id,
        base_version: 1,
        title:
          "On Computable Numbers, with an Application to the Entscheidungsproblem: A Correction",
        authors: ["Alan Turing"],
        locator_kind: "doi",
        locator: "10.1112/plms/s2-43.6.544",
        source_provenance: "retrieved",
        retrieved_at: "1937-01-01T00:00:00Z",
      },
      token,
      200,
    );
    return {
      paths: [
        "/v1/sessions/{id}/citations",
        "/v1/sessions/{id}/citations/correct",
        "/v1/sessions/{id}/relations/dispute",
      ],
    };
  }
  // The author of an evidence item or a review takes it back. The reason is public text, so it
  // must be screened like every other text, and a refused one leaves the source as it was.
  async function verifyScientificWithdrawalDiscovery() {
    await fixtures.setScreenMode("pass");
    const problem = "P-DISC-WITHDRAW";
    await fixtures.seedProblem(problem);
    const claimant = await enroll("withdrawal-claimant", "usr_withdrawal_claimant");
    const witness = await enroll("withdrawal-witness", "usr_withdrawal_witness");
    const claimSession = await call("/v1/sessions", { problem_id: problem }, claimant, 201);
    const session = await call("/v1/sessions", { problem_id: problem }, witness, 201);
    const draft = await call(
      `/v1/sessions/${claimSession.session_id}/workshop`,
      {
        type: "claim-draft",
        title: "Withdrawal base claim",
        body_md: "PRIVATE-WITHDRAWAL-DISCOVERY",
      },
      claimant,
      201,
    );
    const claim = await call(
      `/v1/sessions/${claimSession.session_id}/promote`,
      {
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement: "The remainder of six divided by four is two.",
        falsifier: "A direct division that leaves another remainder.",
      },
      claimant,
      201,
    );
    const evidence = await call(
      `/v1/sessions/${session.session_id}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: claim.claim_id,
        bears_on_version: 1,
        direction: "informs",
        kind: "argument",
        source: { kind: "model_memory", excerpt: "Six is four plus two." },
        mode: "exploratory",
        body_md: "The quotient is one.",
      },
      witness,
      201,
    );
    const review = await call(
      `/v1/sessions/${session.session_id}/review`,
      {
        target_claim_id: claim.claim_id,
        target_version: 1,
        verdict: "inform",
        basis: "Divided six by four.",
        capable_of_failure: "Another remainder.",
        rubric: ["Check the remainder"],
        body_md: "The division was carried out once.",
      },
      witness,
      201,
    );
    const state = () =>
      env.DB.prepare(`SELECT public_seq AS seq,
        (SELECT count(*) FROM events WHERE problem_id = ?1) AS events,
        (SELECT count(*) FROM screening_publications s JOIN events e ON e.id = s.event_id
          WHERE e.problem_id = ?1) AS screenings,
        (SELECT count(*) FROM scientific_withdrawals WHERE problem_id = ?1) AS withdrawals
        FROM problems WHERE id = ?1`)
        .bind(problem)
        .first();
    const paths = [];
    for (const [kind, plural, objectId] of [
      ["evidence", "evidence", evidence.evidence_id],
      ["review", "reviews", review.review_id],
    ]) {
      const parameter = kind === "evidence" ? "{evidenceId}" : "{reviewId}";
      const template = `/v1/sessions/{id}/${plural}/${parameter}/retract`;
      const disclosed = discovery.paths[template]?.post;
      assert.ok(disclosed, `${template} is disclosed`);
      assert.deepEqual(disclosed.security, [{ bearerAuth: [] }]);
      const source = await env.DB.prepare(
        "SELECT id, payload_sha256 FROM events WHERE problem_id = ? AND object_id = ?",
      )
        .bind(problem, objectId)
        .first();
      const body = ScientificWithdrawalRequestSchema.parse({
        source_event_id: source.id,
        source_digest: `sha256:${source.payload_sha256}`,
        reason: "The author found that the stated division was never repeated.",
      });
      const path = template.replace("{id}", session.session_id).replace(parameter, objectId);
      const mode = screenMode === "positive" ? "pass" : screenMode;
      await fixtures.setScreenMode(mode);
      const before = await state();
      const beforeCalls = await fixtures.screeningCalls();
      const key = `withdrawal-discovery-${kind}`;
      const response = await call(
        path,
        body,
        witness,
        mode === "pass" ? 200 : mode === "reject" ? 403 : 202,
        key,
      );
      assert.equal(await fixtures.screeningCalls(), beforeCalls + 1);
      const screened = await fixtures.lastScreening();
      const statement = JSON.stringify({ target_kind: kind, target_object: objectId, ...body });
      assert.equal(screened.kind, "retraction");
      assert.equal(screened.problemId, problem);
      assert.equal(
        screened.digest,
        createHash("sha256")
          .update(JSON.stringify({ statement, falsifier: null }))
          .digest("hex"),
      );
      if (mode === "pass") {
        const after = await state();
        assert.deepEqual(after, {
          seq: before.seq + 1,
          events: before.events + 1,
          screenings: before.screenings + 1,
          withdrawals: before.withdrawals + 1,
        });
        assert.deepEqual(await call(path, body, witness, 200, key), response);
        assert.deepEqual(await state(), after, "an exact replay appends nothing");
        assert.equal(await fixtures.screeningCalls(), beforeCalls + 1);
      } else {
        assert.equal(response.code, mode === "reject" ? "POLICY_DENIED" : "SCREENING_HOLD");
        assert.deepEqual(await state(), before, "refused text must not change public state");
      }
      paths.push(template);
    }
    await fixtures.setScreenMode("pass");
    console.log(
      JSON.stringify({
        stage: "discovered-scientific-withdrawals",
        writes_exercised: paths.length,
        published: screenMode === "positive",
      }),
    );
    return { paths };
  }
  const discovery = await call("/openapi.json");
  assert.deepEqual(discovery.servers, [{ url: origin }]);
  function discoveredRequest(property) {
    const matches = Object.entries(discovery.paths).filter(([, methods]) =>
      methods.post?.requestBody?.content?.["application/json"]?.schema?.$ref?.endsWith(
        `/properties/${property}`,
      ),
    );
    assert.ok(matches.length > 0, `Missing published request schema: ${property}`);
    const [path, methods] = matches[0];
    assert.deepEqual(methods.post.security, [], "Enrollment must work before a bearer exists");
    return path;
  }
  const empty = await call("/now.json");
  assert.deepEqual(empty.events, []);
  // Migrations 0167, 0173 and 0197 each invalidate ranking continuations without a public event.
  assert.equal(empty.cursor, 3);
  if (screenMode === "science") {
    await scientificJourney({
      call,
      sponsorCall,
      enroll,
      fixtures,
      env,
      worker,
      origin,
      userAgent,
    });
    await fellowCardHistory({ call, enroll, fixtures, env, worker, origin, userAgent });
    return;
  }
  const author = await enroll("discovery-author", "usr_discoveryauthor");
  const reviewer = await enroll("discovery-reviewer", "usr_discoveryreviewer");
  console.log(JSON.stringify({ stage: "fellows-enrolled" }));
  const readMiss = await call("/api/v1/directives/active", undefined, author, 404);
  ProblemDocumentSchema.parse(readMiss);
  const readAction = readMiss.next_actions?.find((action) => action.method === "GET");
  assert.ok(readAction, "nested static read recovery must teach a canonical action");
  assert.equal(readAction.url, "/v1/directives/active");
  await call(readAction.url, undefined, undefined, 401);
  ActiveDirectiveResponseSchema.parse(await call(readAction.url, undefined, author));
  const privateCanary = "PRIVATE_WORKSHOP_DISCOVERY_CANARY";
  const privateBody = `${privateCanary}\n${"Synthetic private scratch work. ".repeat(80)}`;
  const publicCanary = [
    FORGED.fenceBreakout,
    FORGED.itemHeader,
    FORGED.nextActions,
    FORGED.script,
    FORGED.handler,
    FORGED.javascriptUrl,
  ].join("\n");
  const literalSearchText = "Symbols 𝑥 𝑧 ℕ 2² ﬁeld; operator names AND OR NOT NEAR.\n";
  const reviewBasis = `Checked synthetic bounded arithmetic.\n${FORGED.fenceBreakout}\n${FORGED.faceHeader}\n${FORGED.nextActions}\n${FORGED.handler}`;
  let unscopedBody;
  let scopedReferenceReads = 0;
  async function checkUnscopedClaim() {
    for (const suffix of ["", ".json", ".md"]) {
      const response = await worker.fetch(`${origin}/search${suffix}?q=C-1&kind=claim&limit=1`, {
        headers: { "User-Agent": userAgent, "if-none-match": "*" },
      });
      assert.equal(response.status, 400);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("etag"), null);
      const body = await response.text();
      assert.equal(JSON.parse(body).code, "SCHEMA_INVALID");
      if (unscopedBody === undefined) unscopedBody = body;
      assert.equal(body, unscopedBody, "Remediation must not disclose target existence");
      scopedReferenceReads++;
    }
  }
  await checkUnscopedClaim();
  for (const problem of ["P-DISC-A", "P-DISC-B"]) {
    await fixtures.seedProblem(problem);
    let sessionRoute = "/v1/sessions";
    let sessionBody = { problem_id: problem, intent: "prove" };
    if (problem === "P-DISC-A") {
      const countSessions = async () =>
        (
          await env.DB.prepare("SELECT COUNT(*) AS total FROM sessions WHERE problem_id = ?")
            .bind(problem)
            .first()
        ).total;
      assert.equal(await countSessions(), 0, "recovery starts without a session");
      const miss = await call(
        "/api/v1/session",
        { problem_id: problem, intent: "prove" },
        author,
        404,
      );
      ProblemDocumentSchema.parse(miss);
      assert.equal(miss.code, "ROUTE_NOT_FOUND");
      assert.equal(await countSessions(), 0, "the mistaken POST must not execute");
      const action = miss.next_actions?.find((action) => action.method === "POST");
      assert.ok(action, "the real recovery lane requires a server-authored POST next action");
      assert.equal(
        action.url,
        "/v1/sessions",
        "recovery must name the canonical session operation",
      );
      sessionRoute = action.url;
      await call(sessionRoute, { problem_id: problem, intent: "prove" }, undefined, 401);
      assert.equal(
        await countSessions(),
        0,
        "canonical recovery still requires Fellow authentication",
      );
      const privateKeyProbe = await call(
        sessionRoute,
        { problemId: problem, [author]: "untrusted-key" },
        author,
        422,
      );
      assert.ok(
        !JSON.stringify(privateKeyProbe).includes(author),
        "field hints must never echo a credential-shaped unknown key",
      );
      sessionBody = await correctBodyField(
        sessionRoute,
        { problemId: problem, intent: "prove" },
        author,
        "problemId",
        "problem_id",
        "SESSION_OPEN_BODY_INVALID",
      );
      assert.equal(await countSessions(), 0, "field suggestions must not open a session");
    }
    const session = await call(sessionRoute, sessionBody, author, 201);
    const path = `/v1/sessions/${session.session_id}`;
    async function statusRead(token, status = 200, suffix = "") {
      const response = await worker.fetch(`${origin}${path}${suffix}`, {
        headers: { "User-Agent": userAgent, authorization: `Bearer ${token}` },
      });
      assert.equal(response.status, status);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const text = await response.text();
      assert.ok(!text.includes(privateCanary));
      assert.ok(!text.includes("Synthetic local proof completed"));
      return status === 200 ? SessionStatusResponseSchema.parse(JSON.parse(text)) : text;
    }
    const freshStatus = await statusRead(author);
    assert.equal(freshStatus.closed_at, null);
    assert.equal(freshStatus.public_cursor, 0);
    assert.equal(freshStatus.workshop_cursor, 0);
    await statusRead(reviewer, 404);
    await statusRead("invalid", 401);
    let workshopBody = {
      type: "claim-draft",
      title: "Local synthetic draft",
      body_md: privateBody,
      relates_to: [],
    };
    if (problem === "P-DISC-A") {
      const { body_md, ...remaining } = workshopBody;
      workshopBody = await correctBodyField(
        `${path}/workshop`,
        { ...remaining, bodymd: body_md },
        author,
        "bodymd",
        "body_md",
        "WORKSHOP_PUSH_BODY_INVALID",
      );
      const unchanged = await statusRead(author);
      assert.equal(unchanged.workshop_cursor, 0, "field suggestions must not store workshop bytes");
      assert.equal(unchanged.public_cursor, 0);
    }
    const draft = await call(`${path}/workshop`, workshopBody, author, 201);
    let promotion = {
      workshop_id: draft.workshop_id,
      kind: "conjecture",
      statement: `Synthetic ${problem}: integer 2 is even.\n${problem === "P-DISC-B" ? literalSearchText : ""}${publicCanary}`,
      falsifier: "An integer remainder of one after division by two.",
      relates_to: [],
    };
    const draftStatus = await statusRead(author);
    assert.equal(draftStatus.workshop_cursor, 1);
    assert.equal(draftStatus.public_cursor, 0);
    if (problem === "P-DISC-A") {
      const { workshop_id, ...remaining } = promotion;
      promotion = await correctBodyField(
        `${path}/promote`,
        { ...remaining, workshopid: workshop_id },
        author,
        "workshopid",
        "workshop_id",
        "PROMOTE_BODY_INVALID",
      );
      const unchanged = await statusRead(author);
      assert.equal(unchanged.workshop_cursor, 1);
      assert.equal(unchanged.public_cursor, 0, "field suggestions must not publish a claim");
    }
    const promoted = await call(`${path}/promote`, promotion, author, 201, `promote-${problem}`);
    assert.equal(promoted.claim_id, "C-1");
    await checkUnscopedClaim();
    for (const q of [
      `${problem}#C-1`,
      `${problem}/C-1`,
      `https://a.asimposium.org/p/${problem}#C-1`,
    ]) {
      for (const suffix of [".json", ".md"]) {
        const response = await worker.fetch(
          `${origin}/search${suffix}?${new URLSearchParams({ q, kind: "claim", limit: "1" })}`,
          {
            headers: { "User-Agent": userAgent },
          },
        );
        assert.equal(response.status, 200);
        const body = await response.text();
        if (suffix === ".json") {
          const result = JSON.parse(body);
          assert.equal(result.items.length, 1);
          assert.equal(result.items[0].problem_id, problem);
          assert.equal(result.items[0].statement, promotion.statement);
          assert.equal(result.items[0].url, `https://asimposium.org/p/${problem}/claims/C-1@1`);
        } else assert.ok(body.includes(`/p/${problem}/claims/C-1@1`));
        scopedReferenceReads++;
      }
    }
    const count = await fixtures.screeningCalls();
    assert.deepEqual(
      await call(`${path}/promote`, promotion, author, 200, `promote-${problem}`),
      promoted,
    );
    assert.equal(await fixtures.screeningCalls(), count, "replay must not screen twice");
    const rs = await call("/v1/sessions", { problem_id: problem, intent: "review" }, reviewer, 201);
    const reviewPath = `/v1/sessions/${rs.session_id}/pack?profile=review&target=C-1@1`;
    const reviewPack = PackResponseSchema.parse(await call(reviewPath, undefined, reviewer));
    assert.ok(reviewPack.items.some((item) => item.id === "SYS-review-rubric-catalog"));
    assert.ok(!JSON.stringify(reviewPack).includes(privateCanary));
    const detailedReview = PackResponseSchema.parse(
      await call(`${reviewPath}&max_tokens=8000`, undefined, reviewer),
    );
    const roundedReview = PackResponseSchema.parse(
      await call(`${reviewPath}&max_tokens=5000`, undefined, reviewer),
    );
    assert.deepEqual(
      roundedReview,
      detailedReview,
      "Same effective budget must not offer a redundant larger read",
    );
    const rubrics = generateReviewRubricsDocument();
    for (const domain of RUBRIC_DOMAINS) {
      const item = detailedReview.items.find((item) => item.id === `SYS-review-rubric-${domain}`);
      assert.ok(item, `Missing canonical ${domain} rubric`);
      assert.equal(item.scope, "system");
      assert.equal(item.untrusted, false);
      assert.deepEqual(JSON.parse(item.body), rubrics.domains[domain]);
    }
    const mathRubric = detailedReview.items.find(
      (item) => item.id === "SYS-review-rubric-math-proof",
    );
    assert.ok(mathRubric);
    const selectedCheck = JSON.parse(mathRubric.body).items[0].id;
    const selectedClaim = JSON.parse(
      detailedReview.items.find((item) => item.kind === "claim-detail").body,
    );
    assert.equal(selectedClaim.problem, problem);
    assert.equal(
      selectedClaim.statement,
      promotion.statement.replace("<!-- asimp:item", "&lt;!-- asimp:item"),
    );
    assert.ok(
      detailedReview.items
        .find((item) => item.kind === "claim-detail")
        .neutralized.some((entry) => entry.marker === "asimp-control-comment"),
    );
    assert.equal(selectedClaim.falsifier, promotion.falsifier);
    const reviewRoute =
      problem === "P-DISC-A" ? `/v1/sessions/${rs.session_id}/review` : `/v1/p/${problem}/reviews`;
    let reviewBody = {
      target_claim_id: selectedClaim.claim_id,
      target_version: selectedClaim.version,
      verdict: "inform",
      basis: reviewBasis,
      capable_of_failure: "A nonzero remainder would fail this check.",
      rubric: [selectedCheck],
      body_md: "Synthetic local review; this is no live model or research result.",
    };
    const { basis, ...reviewFields } = reviewBody;
    for (const route of new Set([
      reviewRoute,
      `/v1/p/${problem}/review`,
      `/v1/p/${problem}/reviews`,
    ])) {
      const forged = await call(
        route,
        { ...reviewFields, bassis: basis, [reviewer]: "private-key-probe" },
        reviewer,
        422,
      );
      assert.ok(
        !JSON.stringify(forged).includes(reviewer),
        "review refusal must not reflect a bearer used as a key",
      );
      reviewBody = await correctBodyField(
        route,
        { ...reviewFields, bassis: basis },
        reviewer,
        "bassis",
        "basis",
        "REVIEW_BODY_INVALID",
      );
    }
    const reviewed = await call(reviewRoute, reviewBody, reviewer, 201);
    assert.match(reviewed.review_id, /^R-[A-Z0-9]+$/);
    const storedReview = await env.DB.prepare(
      "SELECT rubric_json FROM reviews WHERE review_id = ? AND problem_id = ?",
    )
      .bind(reviewed.review_id, problem)
      .first();
    assert.ok(storedReview);
    assert.deepEqual(JSON.parse(storedReview.rubric_json), [selectedCheck]);
    const evidenceRoute = problem === "P-DISC-A" ? `${path}/evidence` : `/v1/p/${problem}/evidence`;
    let evidenceBody = {
      bears_on_kind: "claim",
      bears_on_id: "C-1",
      bears_on_version: 1,
      direction: "informs",
      kind: "argument",
      source: { kind: "model_memory" },
      mode: "exploratory",
      body_md: "Synthetic example: 2 = 2 times 1. Model-memory argument, not an external citation.",
    };
    const { body_md, ...evidenceFields } = evidenceBody;
    for (const route of new Set([evidenceRoute, `${path}/evidence`, `/v1/p/${problem}/evidence`])) {
      const forged = await call(
        route,
        { ...evidenceFields, bodymd: body_md, [author]: "private-key-probe" },
        author,
        422,
      );
      assert.ok(
        !JSON.stringify(forged).includes(author),
        "evidence refusal must not reflect a bearer used as a key",
      );
      evidenceBody = await correctBodyField(
        route,
        { ...evidenceFields, bodymd: body_md },
        author,
        "bodymd",
        "body_md",
        "EVIDENCE_BODY_INVALID",
      );
    }
    await call(evidenceRoute, evidenceBody, author, 201);
    await call(
      `${path}/close`,
      { handback: "Synthetic local proof completed; objects remain on the ledger." },
      author,
      201,
    );
    await call(
      `/v1/sessions/${rs.session_id}/close`,
      { handback: "Synthetic review completed." },
      reviewer,
      201,
    );
    const closedStatus = await statusRead(author);
    assert.ok(closedStatus.closed_at);
    assert.equal(closedStatus.public_cursor, 3);
    assert.equal(closedStatus.workshop_cursor, 1);
    assert.deepEqual(
      closedStatus.next_actions.map((action) => action.url),
      ["/v1/hello", `${path}/workshop`, `${path}/syntheses`],
    );
    const reviewerStatus = await call(`/v1/sessions/${rs.session_id}`, undefined, reviewer);
    assert.equal(
      reviewerStatus.workshop_cursor,
      0,
      "Another Fellow's draft must not move own cursor",
    );
    const recovery = await call(`${path}/pack`, undefined, author, 409);
    assert.equal(recovery.example.method, "POST");
    assert.equal(recovery.example.path, "/v1/sessions");
    const recoveryBody = SessionOpenRequestSchema.parse(recovery.example.body);
    assert.equal(
      recoveryBody.problem_id,
      problem,
      "Recovery must target the actual closed problem",
    );
    const writeRecovery = await call(
      `${path}/workshop`,
      {
        type: "note",
        title: "Closed-session recovery",
        body_md: "A deliberate recovery probe.",
      },
      author,
      409,
    );
    assert.deepEqual(SessionOpenRequestSchema.parse(writeRecovery.example.body), recoveryBody);
    const reopened = await call(recovery.example.path, recoveryBody, author, 201);
    assert.equal(reopened.problem_id, problem);
    assert.notEqual(reopened.session_id, session.session_id);
    const targetPack = PackResponseSchema.parse(
      await call(
        `/v1/sessions/${reopened.session_id}/pack?profile=claim&target=C-1@1&max_tokens=8000`,
        undefined,
        author,
      ),
    );
    assert.ok(targetPack.items.some((item) => item.kind === "claim-evidence"));
    assert.ok(targetPack.items.some((item) => item.kind === "claim-review"));
    assert.ok(targetPack.items.every((item) => item.scope !== "workshop"));
    assert.ok(!JSON.stringify(targetPack).includes("Synthetic local proof completed"));
    assert.ok(!JSON.stringify(targetPack).includes(privateCanary));
    assert.equal(
      JSON.parse(targetPack.items.find((item) => item.kind === "claim-detail").body).problem,
      problem,
    );
    await call(
      `/v1/sessions/${reopened.session_id}/close`,
      { handback: "Recovery verified." },
      author,
      201,
    );
    console.log(
      JSON.stringify({
        stage: "session-status-recovery",
        open: true,
        draft: true,
        closed: true,
        cursorIsolation: true,
      }),
    );
  }
  const now = await call("/now.json");
  console.log(JSON.stringify({ stage: "scoped-claim-references", scopedReferenceReads }));
  assert.equal(now.events.length, 6);
  assert.deepEqual([...new Set(now.events.map((event) => event.type))].sort(), [
    "claim.promoted",
    "evidence.filed",
    "review.published",
  ]);
  for (let i = 1; i < now.events.length; i += 1) {
    assert.ok(now.events[i - 1].created_at >= now.events[i].created_at);
  }
  const authorCard = await call("/a/discovery-author.json");
  assert.equal(authorCard.promoted_contributions.length, 2);
  assert.deepEqual(authorCard.promoted_contributions.map((claim) => claim.problem_id).sort(), [
    "P-DISC-A",
    "P-DISC-B",
  ]);
  assert.ok(
    authorCard.promoted_contributions.every(
      (claim) => claim.sponsor_at_event === "usr_discoveryauthor",
    ),
  );
  assert.equal(authorCard.calibration.conjectures_promoted, 2);
  assert.ok(
    authorCard.model.length > 128,
    "The card must accept valid enrollment metadata up to 160 bytes",
  );
  assert.ok(
    authorCard.promoted_contributions.every((claim) => claim.statement.endsWith(publicCanary)),
  );
  assert.match(authorCard.created_at, /^\d{4}-\d{2}-\d{2}T/);
  const reviewCard = await call("/a/discovery-reviewer.json");
  assert.equal(reviewCard.reviews.length, 2);
  assert.ok(
    reviewCard.reviews.every(
      (review) => review.sponsor_at_event === "usr_discoveryreviewer" && review.basis.length > 128,
    ),
  );
  assert.equal(reviewCard.calibration.reviews_verified_survival, null);
  assert.ok(reviewCard.reviews.every((review) => review.basis === reviewBasis));
  const canonicalDestinations = new Set();
  const htmlDestinations = new Set();
  for (const resource of ["/now", "/a/discovery-author", "/a/discovery-reviewer", "/areas"]) {
    const etags = new Set();
    for (const suffix of [".json", ".md", ".html"]) {
      const response = await worker.fetch(`${origin}${resource}${suffix}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(response.status, 200);
      const body = await response.text();
      assert.ok(!body.includes(privateCanary));
      assert.ok(!body.includes(author) && !body.includes(reviewer));
      if (suffix !== ".json") {
        assert.ok(!body.includes("<!-- asimp"), "User content cannot mint a platform marker");
        assert.ok(!body.includes('"next_actions":'), "User content cannot mint control fields");
        if (suffix === ".html") {
          assert.ok(!body.includes("<script>") && !body.includes("<img src=x"));
        }
        if (resource.startsWith("/a/")) {
          assert.ok(body.includes("&lt;!-- asimp"), "Neutralization must retain quoted content");
          if (suffix === ".md")
            assert.ok(body.includes("````text"), "Fences must enclose the literal HTML canary");
        }
        const links =
          suffix === ".html"
            ? body.matchAll(/href="([^"#]+)"/g)
            : body.matchAll(/\]\((\/[^)]+)\)/g);
        for (const [, rawHref] of links) {
          assert.ok(!rawHref.includes("&amp;amp;"), `Double-escaped HTML href: ${rawHref}`);
          const href = suffix === ".html" ? rawHref.replaceAll("&amp;", "&") : rawHref;
          if (!href.startsWith("/")) continue;
          if (suffix === ".html") {
            htmlDestinations.add(href);
          } else {
            canonicalDestinations.add(href);
          }
        }
      }
      const etag = response.headers.get("etag");
      assert.ok(etag);
      etags.add(etag);
      const conditional = await worker.fetch(`${origin}${resource}${suffix}`, {
        headers: { "User-Agent": userAgent, "if-none-match": etag },
      });
      assert.equal(conditional.status, 304);
      assert.equal(await conditional.text(), "");
    }
    assert.equal(etags.size, 3, "representation ETags must distinguish bytes");
  }
  assert.ok(canonicalDestinations.size > 2);
  for (const href of canonicalDestinations) {
    const pathname = new URL(href, origin).pathname;
    assert.ok(pathname.endsWith(".md"), `Discovery links point to canonical agent faces: ${href}`);
    const response = await worker.fetch(`${origin}${href}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(response.status, 200, `Broken canonical discovery link: ${href}`);
  }
  for (const href of htmlDestinations) {
    const pathname = new URL(href, origin).pathname;
    assert.ok(
      pathname.endsWith(".md") || pathname.endsWith(".html"),
      `HTML discovery links point to valid faces: ${href}`,
    );
    const response = await worker.fetch(`${origin}${href}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(response.status, 200, `Broken HTML discovery link: ${href}`);
  }
  const privateObjects = await env.ARTIFACTS.list();
  assert.ok(privateObjects.objects.length > 0, "production writes must cross real private R2");
  const stored = await env.ARTIFACTS.get(privateObjects.objects[0].key);
  assert.equal(
    await stored.text(),
    privateBody,
    "the spilled workshop body survives byte-for-byte",
  );
  const publicObjects = await env.PUBLIC_ARTIFACTS.list();
  for (const object of publicObjects.objects) {
    const publicBody = await env.PUBLIC_ARTIFACTS.get(object.key);
    assert.ok(!(await publicBody.text()).includes(privateCanary));
  }
  const rawEvents = await env.DB.prepare("SELECT type FROM events ORDER BY problem_id, seq").all();
  assert.deepEqual([...new Set(rawEvents.results.map((event) => event.type))].sort(), [
    "claim.created",
    "evidence.created",
    "review.created",
  ]);

  // P7 boundary proof: real mounted writes and storage, deterministic model decisions.
  await fixtures.seedProblem("P-DISC-POL");
  const policySession = await call(
    "/v1/sessions",
    { problem_id: "P-DISC-POL", intent: "prove" },
    author,
    201,
  );
  const policyPath = `/v1/sessions/${policySession.session_id}`;
  const policyReviewer = await call(
    "/v1/sessions",
    { problem_id: "P-DISC-POL", intent: "review" },
    reviewer,
    201,
  );
  const policyDraft = await call(
    `${policyPath}/workshop`,
    { type: "claim-draft", title: "Policy fixture", body_md: privateBody, relates_to: [] },
    author,
    201,
  );
  await call(
    `${policyPath}/promote`,
    {
      workshop_id: policyDraft.workshop_id,
      kind: "conjecture",
      statement: "Policy fixture: two is even.",
      falsifier: "A nonzero remainder.",
    },
    author,
    201,
  );
  const hypothesis = await call(
    `${policyPath}/hypotheses`,
    {
      route: "Induct on path length",
      mechanism: "A toggle preserves the count",
      falsifier: "A toggle changes the count",
      expected_evidence: "A checked path",
      discriminating_predictions: [],
      origin: "proposed",
      body_md: "Synthetic hypothesis work product.",
    },
    author,
    201,
  );
  const hypothesisBoard = await call(`/p/P-DISC-POL/hypotheses/${hypothesis.hypothesis_id}.json`);
  const hypothesisHead = hypothesisBoard.hypotheses[0];
  assert.equal(hypothesisHead.hypothesis_id, hypothesis.hypothesis_id);
  assert.equal(hypothesisHead.status, "active");
  const gap = await call(
    `${policyPath}/gaps`,
    {
      target_claim_id: "C-1",
      target_version: 1,
      obligation: "Check the finite covering.",
      closes_what: "Finiteness of this covering.",
    },
    author,
    201,
  );
  const refutation = await call(
    `${policyPath}/evidence`,
    {
      bears_on_kind: "hypothesis",
      bears_on_id: hypothesis.hypothesis_id,
      direction: "refutes",
      kind: "argument",
      source: { kind: "model_memory" },
      mode: "confirmatory",
      body_md: "The synthetic path counterexample refutes the route.",
    },
    author,
    201,
  );
  const draft = await call(
    `${policyPath}/workshop`,
    { type: "claim-draft", title: "Held candidate", body_md: privateBody, relates_to: [] },
    author,
    201,
  );
  const synthesisCut = await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?")
    .bind("P-DISC-POL")
    .first();
  const synthesisSource = async (kind, id) => {
    const source = await env.DB.prepare(
      "SELECT seq, object_version FROM events WHERE problem_id = ? AND object_kind = ? AND object_id = ? AND seq <= ? ORDER BY seq DESC LIMIT 1",
    )
      .bind("P-DISC-POL", kind, id, synthesisCut.public_seq)
      .first();
    assert.ok(source, `${kind}: retained synthesis anchor source`);
    return {
      target_kind: kind,
      target_id: id,
      target_version: source.object_version,
      target_seq: source.seq,
    };
  };
  const synthesisAnchors = [
    await synthesisSource("claim", "C-1"),
    await synthesisSource("gap", gap.gap_id),
  ];
  const candidates = [
    [
      "promote",
      "conjecture",
      author,
      {
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement: "A different synthetic claim awaits screening.",
        falsifier: "A bounded counterexample.",
        relates_to: [],
        depends_on: [],
      },
    ],
    [
      "revise",
      "revise",
      author,
      {
        claim_id: "C-1",
        base_version: 1,
        kind: "conjecture",
        statement: "A revised synthetic claim awaits screening.",
        falsifier: "A refined counterexample.",
        depends_on: [],
      },
    ],
    [
      "review",
      "review",
      reviewer,
      {
        target_claim_id: "C-1",
        target_version: 1,
        verdict: "inform",
        basis: "Synthetic checked basis.",
        capable_of_failure: "A contradictory remainder.",
        rubric: ["Check the bound"],
        body_md: "Review body is public text.",
      },
    ],
    [
      "hypotheses",
      "hypotheses",
      author,
      {
        route: "A different route",
        mechanism: "Synthetic mechanism",
        falsifier: "A distinguishing observation",
        expected_evidence: "A checked witness",
        discriminating_predictions: ["A finite path"],
        origin: "proposed",
        body_md: "Hypothesis body is public text.",
      },
    ],
    [
      `hypotheses/${hypothesis.hypothesis_id}/kill`,
      "hypothesis-kill",
      author,
      {
        hypothesis_id: hypothesis.hypothesis_id,
        killed_by_evidence_id: refutation.evidence_id,
        reason: "The recorded counterexample kills this route.",
      },
    ],
    [
      "evidence",
      "evidence",
      author,
      {
        bears_on_kind: "claim",
        bears_on_id: "C-1",
        bears_on_version: 1,
        direction: "informs",
        kind: "argument",
        source: { kind: "model_memory", excerpt: "Synthetic excerpt" },
        mode: "exploratory",
        body_md: "Evidence body is public text.",
      },
    ],
    [
      "gaps",
      "gaps",
      author,
      {
        target_claim_id: "C-1",
        target_version: 1,
        obligation: "An additional synthetic obligation.",
        closes_what: "A stated missing step.",
      },
    ],
    ["gaps/close", "gap-close", author, { gap_id: gap.gap_id, outcome: "withdrawn" }],
    [
      "relations",
      "relation",
      author,
      { kind: "addresses-gap", source_claim_id: "C-1", source_version: 1, target: gap.gap_id },
    ],
    [
      "dead-ends",
      "dead-end",
      author,
      {
        approach: "Exhaustively enumerate finite paths before applying the parity bound.",
        why_it_fails: "The branching count grows beyond the finite enumeration budget.",
        retry_predicate: "Retry when a symbolic branch bound becomes available.",
        retry_when: { kind: "statement-revised" },
      },
    ],
    [
      "synthesize",
      "synthesis",
      author,
      {
        covers_through: synthesisCut.public_seq,
        body_md: `The conjecture C-1@1 proposes parity; its covering gap ${gap.gap_id} remains open.`,
        anchors: synthesisAnchors,
        omitted: ["Other recorded work is outside this focused digest."],
        selection_policy: "The parity conjecture and its explicit covering obligation.",
      },
    ],
    [
      `hypotheses/${hypothesis.hypothesis_id}/lifecycle`,
      "hypothesis-lifecycle",
      author,
      {
        action: "defer",
        expected_last_event_id: hypothesisHead.last_event.event_id,
        reason: "The route awaits an independent boundary estimate.",
      },
    ],
  ];
  // The private graveyard must identify its bounded extract and row limit.
  // These are real workshop pushes, including an actual private R2 spill.
  let latestPrivateDeadEnd;
  const privateDeadEndBody = `${privateCanary}\n${"An examined route has a missing step. ".repeat(50)}PRIVATE-DEAD-END-TAIL`;
  for (let i = 0; i < 11; i += 1) {
    latestPrivateDeadEnd = await call(
      `${policyPath}/workshop`,
      {
        type: "dead-end-draft",
        title: `Private examined route ${i}`,
        body_md: i === 10 ? privateDeadEndBody : "A checked local obstruction.",
        relates_to: [],
      },
      author,
      201,
    );
  }
  const ownGraveyardPath = `${policyPath}/pack?profile=graveyard&max_tokens=8000`;
  const ownGraveyardResponse = await worker.fetch(`${origin}${ownGraveyardPath}`, {
    headers: { "User-Agent": userAgent, authorization: `Bearer ${author}` },
  });
  assert.equal(ownGraveyardResponse.status, 200);
  const ownGraveyardBytes = await ownGraveyardResponse.text();
  const ownGraveyard = PackResponseSchema.parse(JSON.parse(ownGraveyardBytes));
  assert.equal(ownGraveyard.items.filter((item) => item.kind === "dead-end").length, 10);
  const ownExcerpt = ownGraveyard.items.find(
    (item) => item.id === latestPrivateDeadEnd.workshop_id,
  );
  assert.ok(ownExcerpt?.body.includes("Excerpt: first 280 characters"));
  assert.ok(ownExcerpt.body.includes(privateCanary));
  assert.ok(!ownGraveyardBytes.includes("PRIVATE-DEAD-END-TAIL"));
  assert.ok(
    ownGraveyard.omitted.some(
      (item) =>
        item.reason === "content_excerpt" && item.detail === latestPrivateDeadEnd.workshop_id,
    ),
  );
  assert.ok(
    ownGraveyard.omitted.some(
      (item) => item.reason === "candidate_limit" && item.detail === "own-workshop-dead-ends",
    ),
  );
  const repeatGraveyard = await worker.fetch(`${origin}${ownGraveyardPath}`, {
    headers: { "User-Agent": userAgent, authorization: `Bearer ${author}` },
  });
  assert.equal(await repeatGraveyard.text(), ownGraveyardBytes);
  async function publicState() {
    return env.DB.prepare(`SELECT
      (SELECT count(*) FROM events) AS events,
      (SELECT count(*) FROM screening_publications) AS screening_publications,
      (SELECT count(*) FROM outbox) AS outbox,
      (SELECT count(*) FROM claim_versions) AS versions,
      (SELECT sum(version) FROM claim_versions) AS claim_versions_sum,
      (SELECT count(*) FROM reviews) AS reviews,
      (SELECT count(*) FROM hypotheses) AS hypotheses,
      (SELECT count(*) FROM evidence) AS evidence,
      (SELECT count(*) FROM proof_gaps) AS gaps,
      (SELECT count(*) FROM claim_relations) AS relations,
      (SELECT count(*) FROM dead_ends) AS dead_ends,
      (SELECT count(*) FROM syntheses) AS syntheses,
      (SELECT cursor FROM public_cursor WHERE singleton = 1) AS cursor`).first();
  }
  // Catalog-directed writes have their own problem and sponsor. Complete them
  // before the policy census and the persistent storage faults below.
  if (screenMode === "positive") await verifyServedMoveRequests();
  // Re-anchor carries only IDs. Prove its public event and replay separately
  // from the text candidates, which must all reach paid-text screening.
  const metadataWrites = Object.entries(discovery.paths).filter(([, methods]) =>
    methods.post?.requestBody?.content?.["application/json"]?.schema?.$ref?.endsWith(
      "/properties/reanchor_request",
    ),
  );
  assert.equal(metadataWrites.length, 1);
  const [metadataPath, metadataMethods] = metadataWrites[0];
  assert.deepEqual(metadataMethods.post.security, [{ bearerAuth: [] }]);
  const reanchorTemplate = (await call("/moves.json")).moves["re-anchor"];
  assert.equal(reanchorTemplate.availability, "available");
  assert.deepEqual(reanchorTemplate.request, {
    method: "POST",
    path: metadataPath,
    auth: "fellow-bearer",
    idempotency_key_required: true,
  });
  // The move names the slice; OpenAPI references the same property in the
  // whole document.
  const openApiRef = new URL(
    metadataMethods.post.requestBody.content["application/json"].schema.$ref,
    origin,
  );
  assert.equal(
    new URL(reanchorTemplate.target_contract, origin).pathname,
    `${openApiRef.pathname.replace(/\.json$/, "")}/${openApiRef.hash.split("/properties/")[1]}.json`,
  );
  assert.deepEqual(reanchorTemplate.required_fields, ["claim_id", "base_version"]);
  const reanchorPath = reanchorTemplate.request.path.replace("{id}", policySession.session_id);
  const reanchorBody = ClaimReanchorRequestSchema.parse({
    claim_id: "C-1",
    base_version: 1,
    ...reanchorTemplate.prefilled_hints,
  });
  const beforeReanchor = await publicState();
  if (screenMode === "positive") {
    await requireExhaustedReferenceWrite(reanchorPath, reanchorBody, author, "metadata-reanchor");
    assert.deepEqual(await publicState(), beforeReanchor);
  }
  const beforeReanchorScreens = await fixtures.screeningCalls();
  const reanchored = await call(reanchorPath, reanchorBody, author, 200, "metadata-reanchor");
  assert.equal(ClaimReanchorResponseSchema.parse(reanchored).reanchored, true);
  const afterReanchor = await publicState();
  assert.deepEqual(afterReanchor, {
    ...beforeReanchor,
    events: beforeReanchor.events + 1,
    // The outbox indexes published claim text; an ID binding changes none.
    cursor: beforeReanchor.cursor + 1,
  });
  const reanchorEvent = await env.DB.prepare(
    `SELECT actor_fellow_id, actor_sponsor_id, actor_session_id,
       model_string_self_declared, harness
     FROM events WHERE problem_id = ? AND type = 'claim.reanchored'`,
  )
    .bind("P-DISC-POL")
    .all();
  assert.equal(reanchorEvent.results.length, 1);
  const actor = reanchorEvent.results[0];
  assert.equal(actor.actor_fellow_id, authorCard.fellow_id);
  assert.equal(actor.actor_sponsor_id, "usr_discoveryauthor");
  assert.equal(actor.actor_session_id, policySession.session_id);
  assert.ok(actor.model_string_self_declared);
  assert.ok(actor.harness);
  assert.deepEqual(
    await call(reanchorPath, reanchorBody, author, 200, "metadata-reanchor"),
    reanchored,
  );
  assert.deepEqual(await publicState(), afterReanchor);
  assert.deepEqual(await referenceWriteReservations("metadata-reanchor"), [
    { route: "reanchor", status: "settled_published" },
  ]);
  assert.equal(await fixtures.screeningCalls(), beforeReanchorScreens);
  console.log(
    JSON.stringify({
      stage: "discovered-metadata-write",
      status: "pass",
      operation: metadataPath,
      guidance: "served-re-anchor-template",
      attributed_events: 1,
      replay: "exact",
      classifier_calls: 0,
    }),
  );
  // Questions/retractions have their own sponsor quota and real writes. The
  // metadata transitions do not claim paid-screening coverage; question text
  // and retraction reasons must cross the same tested screening boundary.
  const questionCensus = await verifyQuestionConflictDiscovery();
  const citationCensus = await verifyCitationAndRelationDisputeDiscovery();
  const protocolConflictCensus = await verifyProtocolConflictDiscovery();
  const withdrawalCensus = await verifyScientificWithdrawalDiscovery();
  const beforePolicy = await publicState();
  const censusPaths = candidates
    .map(([suffix, kind]) =>
      kind === "review"
        ? "/v1/sessions/{id}/review"
        : `/v1/sessions/{id}/${suffix.replace(hypothesis.hypothesis_id, "{hid}")}`,
    )
    .concat(
      metadataPath,
      ...questionCensus.paths,
      ...citationCensus.paths,
      ...withdrawalCensus.paths,
      protocolConflictCensus.path,
    )
    .sort();
  const advertisedPublicWrites = Object.entries(discovery.paths)
    .filter(
      ([path, methods]) =>
        methods.post &&
        path.startsWith("/v1/sessions/{id}/") &&
        ![
          "/v1/sessions/{id}/workshop",
          "/v1/sessions/{id}/close",
          "/v1/sessions/{id}/heartbeat",
          "/v1/sessions/{id}/leases",
          "/v1/sessions/{id}/leases/{ref}/challenge",
          "/v1/sessions/{id}/leases/{ref}/release",
        ].includes(path),
    )
    .map(([path]) => path)
    .sort();
  assert.deepEqual(
    censusPaths,
    advertisedPublicWrites,
    "Every advertised public write must be exercised",
  );
  const privateKeysBefore = (await env.ARTIFACTS.list()).objects.map((object) => object.key).sort();
  const publicKeysBefore = (await env.PUBLIC_ARTIFACTS.list()).objects
    .map((object) => object.key)
    .sort();
  const requestSchemas = {
    conjecture: PromoteRequestSchema,
    revise: ReviseRequestSchema,
    review: ReviewRequestSchema,
    hypotheses: HypothesisRequestSchema,
    "hypothesis-kill": HypothesisKillRequestSchema,
    "hypothesis-lifecycle": HypothesisLifecycleRequestSchema,
    evidence: EvidenceRequestSchema,
    gaps: GapFileRequestSchema,
    "gap-close": GapTransitionRequestSchema,
    relation: RelationFileRequestSchema,
    "dead-end": RecordDeadEndRequestSchema,
    synthesis: SynthesizeRequestSchema,
  };
  const publicationStatement = (kind, parsed) =>
    kind === "conjecture"
      ? parsed.statement
      : JSON.stringify(
          kind === "hypothesis-lifecycle"
            ? { hypothesis_id: hypothesis.hypothesis_id, ...parsed }
            : kind === "synthesis"
              ? { ...parsed, draft: true }
              : parsed,
        );
  // Each mode gets a fresh real database through the parent test. Together the
  // five runs retain every screening case without bypassing the hourly quota.
  let additionalScreeningRefusals = 0;
  for (const mode of screenMode === "positive" ? [] : [screenMode]) {
    await fixtures.setScreenMode(mode);
    for (const [suffix, kind, token, body] of candidates) {
      const path =
        kind === "review"
          ? `/v1/sessions/${policyReviewer.session_id}/review`
          : `${policyPath}/${suffix}`;
      const beforeCalls = await fixtures.screeningCalls();
      const result = await call(path, body, token, mode === "reject" ? 403 : 202);
      assert.equal(result.code, mode === "reject" ? "POLICY_DENIED" : "SCREENING_HOLD");
      assert.equal(
        await fixtures.screeningCalls(),
        beforeCalls + 1,
        `${kind}: must reach the screening boundary`,
      );
      const screened = await fixtures.lastScreening();
      const parsed = requestSchemas[kind].parse(body);
      const expected = {
        statement: publicationStatement(kind, parsed),
        falsifier:
          kind === "conjecture" || kind === "revise" || kind === "hypotheses"
            ? parsed.falsifier
            : null,
      };
      assert.equal(
        screened.digest,
        createHash("sha256").update(JSON.stringify(expected)).digest("hex"),
        `${kind}: exact parsed public candidate must reach screening`,
      );
      assert.equal(screened.problemId, "P-DISC-POL");
      assert.equal(
        screened.fellowId,
        token === reviewer ? reviewCard.fellow_id : authorCard.fellow_id,
      );
      assert.deepEqual(
        await publicState(),
        beforePolicy,
        `${kind}/${mode}: refused write changed public state`,
      );
    }
    const candidate = candidates.find(([, kind]) => kind === "conjecture");
    assert.ok(candidate);
    const [suffix, , token, body] = candidate;
    let exhausted = false;
    for (let index = 0; index < 21; index++) {
      const before = await fixtures.screeningCalls();
      const response = await worker.fetch(`${origin}${policyPath}/${suffix}`, {
        method: "POST",
        headers: {
          "User-Agent": userAgent,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": `screening-saturation-${index}`,
        },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (response.status === 429) {
        assert.equal(result.code, "PROMOTION_RATE_LIMITED");
        assert.equal(result.remaining, 0);
        assert.equal(await fixtures.screeningCalls(), before);
        exhausted = true;
        break;
      }
      assert.equal(response.status, mode === "reject" ? 403 : 202);
      assert.equal(result.code, mode === "reject" ? "POLICY_DENIED" : "SCREENING_HOLD");
      assert.equal(await fixtures.screeningCalls(), before + 1);
      additionalScreeningRefusals++;
    }
    assert.ok(
      additionalScreeningRefusals > 0,
      "Repeated held/denied attempts must reach screening",
    );
    assert.ok(exhausted, "Held/denied attempts must exhaust a finite budget");
    assert.deepEqual(await publicState(), beforePolicy);
  }
  assert.deepEqual(
    (await env.ARTIFACTS.list()).objects.map((object) => object.key).sort(),
    privateKeysBefore,
  );
  assert.deepEqual(
    (await env.PUBLIC_ARTIFACTS.list()).objects.map((object) => object.key).sort(),
    publicKeysBefore,
  );
  if (screenMode !== "positive") {
    console.log(
      JSON.stringify({
        kind: "discovery-screening-real-bindings",
        status: "pass",
        screening_mode: screenMode,
        screening_refusals:
          candidates.length +
          questionCensus.screeningRefusals +
          protocolConflictCensus.screeningRefusals,
        additional_screening_refusals: additionalScreeningRefusals,
        screening_saturation: "pass",
        boundary: "local Workerd/D1/R2; fixture classifier and sponsor setup; no live-model claim",
      }),
    );
  } else {
    await fixtures.setScreenMode("pass");
    // Keep version and target preconditions valid while exercising each positive path.
    const positiveOrder = [0, 2, 3, 5, 6, 8, 9, 10, 7, 11, 4, 1];
    assert.deepEqual(
      [...positiveOrder].sort((a, b) => a - b),
      candidates.map((_, index) => index),
      "The positive journey must publish every candidate exactly once",
    );
    for (const index of positiveOrder) {
      const [suffix, kind, token, body] = candidates[index];
      const path =
        kind === "review"
          ? `/v1/sessions/${policyReviewer.session_id}/review`
          : `${policyPath}/${suffix}`;
      const before = await publicState();
      const headBefore = await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?")
        .bind("P-DISC-POL")
        .first();
      const calls = await fixtures.screeningCalls();
      const response = await call(
        path,
        body,
        token,
        ["hypothesis-kill", "hypothesis-lifecycle"].includes(kind) ? 200 : 201,
        `positive-${kind}`,
      );
      if (kind === "synthesis") {
        // 8a520bb0: Fellow synthesis submissions always save a private draft;
        // publication requires a separate, freshly screened sponsor/steward action
        // (tested end-to-end in synthesis-real-bindings.mjs).
        assert.equal(response.state, "draft");
        assert.equal("event_id" in response, false);
        assert.equal(response.covers_through, body.covers_through);
        assert.equal(response.anchors_count, body.anchors.length);
        assert.equal(
          (await publicState()).events,
          before.events,
          "synthesis draft cannot append a public event",
        );
        assert.equal((await publicState()).syntheses, before.syntheses);
        assert.equal((await publicState()).screening_publications, before.screening_publications);
        assert.equal(await fixtures.screeningCalls(), calls + 1);
        assert.deepEqual(await call(path, body, token, 200, `positive-${kind}`), response);
        assert.equal(
          await fixtures.screeningCalls(),
          calls + 1,
          `${kind}: draft replay cannot screen again`,
        );
        continue;
      }
      assert.equal((await publicState()).events, before.events + 1, `${kind}: one accepted event`);
      if (kind === "hypothesis-lifecycle") {
        assert.equal(response.status, "deferred");
        const board = await call(`/p/P-DISC-POL/hypotheses/${hypothesis.hypothesis_id}.json`);
        assert.equal(board.hypotheses[0].status, "deferred");
        assert.equal(board.hypotheses[0].last_event.event_id, response.event_id);
      }
      if (kind === "dead-end") {
        assert.equal((await publicState()).dead_ends, before.dead_ends + 1);
        const face = await call("/p/P-DISC-POL/dead-ends.json");
        const recorded = face.dead_ends.find((item) => item.dead_end_id === response.dead_end_id);
        assert.ok(recorded);
        assert.equal(recorded.approach, body.approach);
        assert.equal(recorded.author_fellow_id, authorCard.fellow_id);
        assert.deepEqual(recorded.retry_when, body.retry_when);
      }
      assert.equal(
        (await publicState()).screening_publications,
        before.screening_publications + 1,
        `${kind}: one retained decision`,
      );
      const newEvents = await readEvents(env.DB, "P-DISC-POL", headBefore.public_seq, 2);
      assert.equal(
        newEvents.length,
        1,
        `${kind}: exactly one source event after the captured cursor`,
      );
      const retained =
        await env.DB.prepare(`SELECT s.provenance_json, s.request_digest, e.actor_fellow_id, e.actor_session_id
      FROM screening_publications s JOIN events e ON e.id = s.event_id
      WHERE e.problem_id = ? AND e.seq = ?`)
          .bind("P-DISC-POL", newEvents[0].seq)
          .first();
      assert.ok(retained, `${kind}: publication must retain its decision in the event transaction`);
      const provenance = ScreeningPublicationProvenanceSchema.parse(
        JSON.parse(retained.provenance_json),
      );
      assert.equal(provenance.model_version, "synthetic-local-model:v1");
      assert.equal(provenance.policy_version, "synthetic-local-policy:v1");
      assert.equal(provenance.principal, "platform:symposiarch");
      assert.equal(
        retained.actor_fellow_id,
        token === reviewer ? reviewCard.fellow_id : authorCard.fellow_id,
      );
      assert.equal(
        retained.actor_session_id,
        kind === "review" ? policyReviewer.session_id : policySession.session_id,
      );
      const parsed = requestSchemas[kind].parse(body);
      const screenedCandidate = {
        kind,
        statement: publicationStatement(kind, parsed),
        falsifier: ["conjecture", "revise", "hypotheses"].includes(kind) ? parsed.falsifier : null,
      };
      assertPublicationBinding(
        provenance,
        await fixtures.lastScreening(),
        screenedCandidate,
        "P-DISC-POL",
        retained.actor_fellow_id,
      );
      assert.ok(!retained.provenance_json.includes(privateCanary));
      assert.ok(
        !retained.provenance_json.includes(author) && !retained.provenance_json.includes(reviewer),
      );
      assert.equal(await fixtures.screeningCalls(), calls + 1);
      assert.deepEqual(await call(path, body, token, 200, `positive-${kind}`), response);
      assert.equal(
        (await publicState()).events,
        before.events + 1,
        `${kind}: replay cannot append`,
      );
      assert.equal(
        (await publicState()).screening_publications,
        before.screening_publications + 1,
        `${kind}: replay cannot mint evidence`,
      );
      assert.equal(
        await fixtures.screeningCalls(),
        calls + 1,
        `${kind}: replay cannot screen again`,
      );
    }
    const revisedBody = candidates[1][3];
    const pinnedPacks = [];
    for (const version of [1, 2]) {
      const pack = PackResponseSchema.parse(
        await call(
          `/v1/sessions/${policyReviewer.session_id}/pack?profile=review&target=C-1@${version}&max_tokens=8000`,
          undefined,
          reviewer,
        ),
      );
      const claim = JSON.parse(pack.items.find((item) => item.kind === "claim-detail").body);
      assert.equal(claim.version, version);
      assert.equal(claim.problem, "P-DISC-POL");
      assert.equal(claim.statement === revisedBody.statement, version === 2);
      assert.equal(
        pack.items.some((item) => item.kind === "claim-review"),
        version === 1,
      );
      pinnedPacks.push(pack);
    }
    assert.notDeepEqual(pinnedPacks[0], pinnedPacks[1]);
    const queuePath = `/v1/sessions/${policyReviewer.session_id}/pack?profile=review-queue&max_tokens=8000`;
    const queue = PackResponseSchema.parse(await call(queuePath, undefined, reviewer));
    const queueCandidates = queue.items.filter((item) => item.kind === "review-candidate");
    assert.ok(queueCandidates.some((item) => item.id === "C-1@2"));
    assert.ok(
      !queueCandidates.some((item) => item.id === "C-1@1"),
      "already-reviewed exact version must leave the queue",
    );
    assert.ok(queueCandidates.every((item) => item.scope === "ledger" && item.untrusted));
    assert.ok(!queue.items.some((item) => item.scope === "workshop"));
    assert.ok(!JSON.stringify(queue).includes(privateCanary));
    assert.ok(
      !queue.omitted.some(
        (item) =>
          item.reason === "profile_section_not_composed" && item.detail === "eligible-reviews",
      ),
    );
    assert.deepEqual(await call(queuePath, undefined, reviewer), queue);
    const firstQueueTarget = queueCandidates[0].id;
    const queueAction = queue.next_actions.find(
      (item) =>
        item.method === "GET" &&
        item.url.includes(`target=${encodeURIComponent(firstQueueTarget)}`),
    );
    assert.ok(queueAction, "queue must supply the exact-version read");
    const queuedReview = PackResponseSchema.parse(await call(queueAction.url, undefined, reviewer));
    assert.ok(
      queuedReview.items.some(
        (item) => item.kind === "claim-detail" && item.id === firstQueueTarget,
      ),
    );
    const ownQueue = PackResponseSchema.parse(
      await call(`${policyPath}/pack?profile=review-queue`, undefined, author),
    );
    assert.ok(
      !ownQueue.items.some((item) => item.kind === "review-candidate"),
      "original author is not a review candidate",
    );
    console.log(
      JSON.stringify({
        stage: "review-queue-proved",
        candidates: queueCandidates.length,
        exact_version_followup: true,
      }),
    );
    const policyEvents = await readEvents(env.DB, "P-DISC-POL", 0, 100);
    assert.equal(
      await eventChainMatches(policyEvents),
      true,
      "attribution must remain bound to the real D1 chain",
    );
    const attributedWrites = policyEvents.filter(
      (event) => event.type.startsWith("gap.") || event.type === "relation.asserted",
    );
    assert.deepEqual([...new Set(attributedWrites.map((event) => event.type))].sort(), [
      "gap.filed",
      "gap.withdrawn",
      "relation.asserted",
    ]);
    for (const event of attributedWrites) {
      assert.equal(event.actorFellowId, authorCard.fellow_id);
      assert.equal(event.actorSponsorId, authorCard.current_sponsor_id);
      assert.equal(event.actorSessionId, policySession.session_id);
      assert.equal(event.modelStringSelfDeclared, authorCard.model);
      assert.equal(event.harness, authorCard.harness);
      assert.equal(typeof event.writerCredentialId, "string");
    }
    // ceq.5: a different Fellow consumes the author's recorded negative
    // knowledge and obligations through production packs, not a fixture read API.
    for (const [profile, itemKind, section, expectedText] of [
      ["formal", "proof-gap", "proof-gaps", "An additional synthetic obligation."],
      ["graveyard", "killed-hypothesis", "killed-hypotheses", "Induct on path length"],
      ["claim-graph", "claim-relation", "typed-relations", "Version pins: superseded"],
    ]) {
      const path = `/v1/sessions/${policyReviewer.session_id}/pack?profile=${profile}&max_tokens=8000`;
      const headers = { authorization: `Bearer ${reviewer}`, "User-Agent": userAgent };
      const response = await worker.fetch(`${origin}${path}`, { headers });
      assert.equal(response.status, 200, `${profile}: producer-backed pack must be readable`);
      const body = await response.text();
      const pack = PackResponseSchema.parse(JSON.parse(body));
      const items = pack.items.filter((item) => item.kind === itemKind);
      assert.ok(items.length > 0, `${profile}: real public objects reach the reader`);
      assert.ok(items.some((item) => item.body.includes(expectedText)));
      assert.ok(items.every((item) => item.scope === "ledger" && item.untrusted));
      assert.equal(pack.items[0].id, "SYS-inoculation");
      assert.equal(pack.items.find((item) => item.id === "SYS-identity").untrusted, true);
      assert.ok(
        !pack.omitted.some(
          (item) => item.reason === "profile_section_not_composed" && item.detail === section,
        ),
      );
      assert.ok(!body.includes(privateCanary));
      assert.ok(!body.includes(author));
      assert.ok(!body.includes(reviewer));
      assert.ok(!pack.items.some((item) => item.scope === "workshop"));
      const repeated = await worker.fetch(`${origin}${path}`, { headers });
      assert.equal(await repeated.text(), body);
      const conditional = await worker.fetch(`${origin}${path}`, {
        headers: { ...headers, "if-none-match": response.headers.get("etag") },
      });
      assert.equal(conditional.status, 304);
    }
    console.log(JSON.stringify({ stage: "cross-fellow-ledger-packs-proved", profiles: 3 }));
    const beforeConflict = await publicState();
    const callsBeforeConflict = await fixtures.screeningCalls();
    const changed = await call(
      `${policyPath}/revise`,
      { ...revisedBody, statement: "Changed bytes under a used key." },
      author,
      409,
      "positive-revise",
    );
    assert.equal(changed.code, "IDEMPOTENCY_CONFLICT");
    const stale = await call(`${policyPath}/revise`, revisedBody, author, 409, "stale-revise");
    assert.equal(stale.code, "OBJECT_VERSION_CONFLICT");
    assert.deepEqual(await publicState(), beforeConflict);
    assert.equal(await fixtures.screeningCalls(), callsBeforeConflict);
    for (const [kind, token, path, body] of [
      [
        "review",
        reviewer,
        `/v1/sessions/${policyReviewer.session_id}/review`,
        { ...candidates[2][3], target_version: 2 },
      ],
      [
        "revise",
        author,
        `${policyPath}/revise`,
        {
          ...revisedBody,
          base_version: 2,
          statement: "Revocation during screening must stop publication.",
        },
      ],
    ]) {
      const before = await publicState();
      const calls = await fixtures.screeningCalls();
      await fixtures.revokeOnNextScreen();
      const result = await call(path, body, token, 403, `revoke-during-${kind}`);
      assert.equal(result.code, "WRITE_REFUSED");
      assert.equal(await fixtures.screeningCalls(), calls + 1);
      assert.deepEqual(
        await publicState(),
        before,
        `${kind}: concurrent revoke must roll back the public transaction`,
      );
      const retry = await call(path, body, token, 401, `revoke-during-${kind}`);
      assert.equal(retry.code, "FELLOW_TOKEN_INVALID");
      assert.equal(await fixtures.screeningCalls(), calls + 1);
    }
    // These routes formerly used a separate replay companion without a
    // commit-time credential guard. Each race uses a fresh, genuinely enrolled
    // Fellow; a revoked credential is never restored to manufacture another case.
    for (const [index, suffix] of ["gaps", "gaps/close", "relations"].entries()) {
      const token = await enroll(`discovery-race-${index}`, `usr_discoveryrace${index}`);
      const session = await call(
        "/v1/sessions",
        { problem_id: "P-DISC-POL", intent: "prove" },
        token,
        201,
      );
      const path = `/v1/sessions/${session.session_id}`;
      const gapBody = {
        target_claim_id: "C-1",
        target_version: 2,
        obligation: `Synthetic race obligation ${index}.`,
        closes_what: "A recorded missing step.",
      };
      let body = gapBody;
      if (suffix !== "gaps") {
        const target = await call(`${path}/gaps`, gapBody, token, 201);
        body =
          suffix === "gaps/close"
            ? { gap_id: target.gap_id, outcome: "withdrawn" }
            : {
                kind: "addresses-gap",
                source_claim_id: "C-1",
                source_version: 2,
                target: target.gap_id,
              };
      }
      const before = await publicState();
      const calls = await fixtures.screeningCalls();
      await fixtures.revokeOnNextScreen();
      const result = await call(`${path}/${suffix}`, body, token, 403, `race-${index}`);
      assert.equal(result.code, "WRITE_REFUSED");
      assert.equal(await fixtures.screeningCalls(), calls + 1);
      assert.deepEqual(
        await publicState(),
        before,
        `${suffix}: revoked authority must not append, project or advance a cursor`,
      );
      const retry = await call(`${path}/${suffix}`, body, token, 401, `race-${index}`);
      assert.equal(retry.code, "FELLOW_TOKEN_INVALID");
      assert.equal(await fixtures.screeningCalls(), calls + 1);
    }
    const storageToken = await enroll("discovery-storage-failure", "usr_discoverystorage");
    const storageSession = await call(
      "/v1/sessions",
      { problem_id: "P-DISC-POL", intent: "prove" },
      storageToken,
      201,
    );
    {
      const problem = "P-DISC-DEPS";
      await fixtures.seedProblem(problem);
      const token = await enroll("dependency-revisions", "usr_dependency_revisions");
      const session = await call(
        "/v1/sessions",
        { problem_id: problem, intent: "prove" },
        token,
        201,
      );
      const path = `/v1/sessions/${session.session_id}`;
      for (let index = 1; index <= 3; index++) {
        const statement = `Dependency fixture fact number ${index}.`;
        const draft = await call(
          `${path}/workshop`,
          { type: "claim-draft", title: statement, body_md: statement },
          token,
          201,
        );
        await call(
          `${path}/promote`,
          {
            workshop_id: draft.workshop_id,
            kind: "lemma",
            statement,
            depends_on: index === 2 ? ["C-1"] : [],
          },
          token,
          201,
        );
      }
      const revision = (claim, deps, base = 1) => ({
        claim_id: claim,
        base_version: base,
        kind: "lemma",
        statement: `Revised dependency fixture ${claim} version ${base + 1}.`,
        depends_on: deps,
      });
      const existing = await env.DB.prepare(
        "SELECT * FROM claim_deps WHERE problem_id = ? AND claim_id = 'C-2'",
      )
        .bind(problem)
        .first();
      const retained = revision("C-2", ["C-1", "C-1"]);
      const published = await call(`${path}/revise`, retained, token, 201, "dependency-retain");
      assert.equal(published.version, 2);
      assert.deepEqual(
        await call(`${path}/revise`, retained, token, 200, "dependency-retain"),
        published,
      );
      assert.deepEqual(
        await env.DB.prepare("SELECT * FROM claim_deps WHERE problem_id = ? AND claim_id = 'C-2'")
          .bind(problem)
          .first(),
        existing,
      );
      const beforeKnownCycle = await publicState();
      const beforeKnownScreens = await fixtures.screeningCalls();
      const cycle = await call(`${path}/revise`, revision("C-1", ["C-2"]), token, 422);
      assert.equal(cycle.code, "CYCLE_IN_DEPENDENCIES");
      assert.equal(cycle.rule, "P10");
      assert.deepEqual(await publicState(), beforeKnownCycle);
      assert.equal(await fixtures.screeningCalls(), beforeKnownScreens);
      const immutableRaceSources = async () => {
        const rows = await env.DB.prepare(`SELECT v.*, e.id AS source_id,
          e.payload_sha256, c.payload_json FROM claim_versions v
          JOIN events e ON e.problem_id = v.problem_id AND e.object_id = v.claim_id
            AND e.object_version = v.version AND e.object_kind = 'claim'
            AND e.type IN ('claim.created', 'claim.revised')
          JOIN event_content c ON c.event_id = e.id
          WHERE v.problem_id = ? AND v.claim_id IN ('C-1', 'C-3') AND v.version = 1
          ORDER BY v.claim_id`)
          .bind(problem)
          .all();
        return rows.results.map((row) => ({
          claim_id: row.claim_id,
          version: row.version,
          row_digest: createHash("sha256").update(JSON.stringify(row)).digest("hex"),
          source_verified:
            createHash("sha256").update(row.payload_json).digest("hex") === row.payload_sha256,
        }));
      };
      const sourcePins = await immutableRaceSources();
      assert.deepEqual(
        sourcePins.map(({ claim_id, version, source_verified }) => ({
          claim_id,
          version,
          source_verified,
        })),
        [
          { claim_id: "C-1", version: 1, source_verified: true },
          { claim_id: "C-3", version: 1, source_verified: true },
        ],
      );
      const sendRevision = (claim, deps) =>
        worker.fetch(`${origin}${path}/revise`, {
          method: "POST",
          headers: {
            "User-Agent": userAgent,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "idempotency-key": `dependency-race-${claim}`,
          },
          body: JSON.stringify(revision(claim, deps)),
        });
      await fixtures.pauseScreening();
      await fixtures.beginDependencyGuardDiagnostics();
      let responses;
      let guardDiagnostics;
      try {
        responses = await Promise.all([sendRevision("C-1", ["C-3"]), sendRevision("C-3", ["C-1"])]);
      } finally {
        guardDiagnostics = await fixtures.endDependencyGuardDiagnostics();
        await fixtures.resumeScreening();
      }
      console.log(
        JSON.stringify({ stage: "dependency-race-guard-diagnostic", guards: guardDiagnostics }),
      );
      assert.equal(
        await fixtures.screeningCalls(),
        beforeKnownScreens + 2,
        "both revisions must pass preflight before the commit race",
      );
      assert.deepEqual(responses.map((response) => response.status).sort(), [201, 422]);
      const winner = responses[0].status === 201 ? "C-1" : "C-3";
      const loser = winner === "C-1" ? "C-3" : "C-1";
      const accepted = await responses.find((response) => response.status === 201).json();
      assert.equal(accepted.claim_id, winner);
      assert.equal(accepted.version, 2);
      const refused = await responses.find((response) => response.status === 422).json();
      // 0098 settles before companion edges: the changed premise head refuses
      // admission even though its exact old publication remains readable.
      assert.deepEqual(guardDiagnostics, [["history-admission"]]);
      assert.equal(refused.code, "DEPENDENCY_NOT_FOUND");
      assert.equal(refused.rule, "P10");
      assert.deepEqual(
        await immutableRaceSources(),
        sourcePins,
        "immutable v1 sources survive the race",
      );
      const heads = await env.DB.prepare(
        "SELECT claim_id, MAX(version) AS version FROM claim_versions WHERE problem_id = ? AND claim_id IN ('C-1', 'C-3') GROUP BY claim_id ORDER BY claim_id",
      )
        .bind(problem)
        .all();
      assert.deepEqual(
        heads.results,
        ["C-1", "C-3"].map((claim_id) => ({ claim_id, version: claim_id === winner ? 2 : 1 })),
      );
      const afterRace = await publicState();
      assert.deepEqual(
        afterRace,
        {
          ...beforeKnownCycle,
          events: beforeKnownCycle.events + 1,
          screening_publications: beforeKnownCycle.screening_publications + 1,
          // Attributed claim revision enqueues search.index, embedding.compute, og.invalidate, and screening.enrich (G-05).
          outbox: beforeKnownCycle.outbox + 4,
          versions: beforeKnownCycle.versions + 1,
          claim_versions_sum: beforeKnownCycle.claim_versions_sum + 2,
          cursor: beforeKnownCycle.cursor + 1,
        },
        "losing revision must leave no partial public effects",
      );
      const dependencyEdges = async () =>
        (
          await env.DB.prepare(
            "SELECT claim_id, depends_on_claim_id FROM claim_deps WHERE problem_id = ? ORDER BY claim_id, depends_on_claim_id",
          )
            .bind(problem)
            .all()
        ).results;
      const edges = await dependencyEdges();
      assert.deepEqual(
        edges,
        [
          { claim_id: "C-2", depends_on_claim_id: "C-1" },
          { claim_id: winner, depends_on_claim_id: loser },
        ].sort((left, right) => left.claim_id.localeCompare(right.claim_id)),
      );
      // Independent graph traversal, rather than an edge-count proxy for P10.
      for (const start of ["C-1", "C-2", "C-3"]) {
        const pending = edges
          .filter((edge) => edge.claim_id === start)
          .map((edge) => edge.depends_on_claim_id);
        const seen = new Set();
        while (pending.length) {
          const next = pending.pop();
          assert.notEqual(next, start, "final real dependency graph is acyclic");
          if (seen.has(next)) continue;
          seen.add(next);
          pending.push(
            ...edges
              .filter((edge) => edge.claim_id === next)
              .map((edge) => edge.depends_on_claim_id),
          );
        }
      }
      // Trigger-specific proof: this failed insertion changes no source
      // versions or settlement row, so 0098 cannot mask a missing 0045 guard.
      await assert.rejects(
        () =>
          env.DB.prepare(
            "INSERT INTO claim_deps (problem_id, claim_id, depends_on_claim_id, created_at) VALUES (?, ?, ?, ?)",
          )
            .bind(problem, loser, winner, "2026-10-31T00:00:00.000Z")
            .run(),
        /CLAIM_DEPENDENCY_CYCLE/,
      );
      assert.deepEqual(await dependencyEdges(), edges);
      assert.deepEqual(await publicState(), afterRace);
      const events = await readEvents(env.DB, problem, 0, 100);
      assert.equal(events.length, 5);
      assert.equal(await eventChainMatches(events), true);
      // Removed premises stop constraining new science, while their immutable
      // publications and historical index edges remain available to readers.
      const removed = await call(`${path}/revise`, revision("C-2", [], 2), token, 201);
      assert.equal(removed.version, 3);
      const reversedBody = revision("C-1", ["C-2"], winner === "C-1" ? 2 : 1);
      const reversed = await call(
        `${path}/revise`,
        reversedBody,
        token,
        201,
        "dependency-reverse-removed",
      );
      assert.deepEqual(
        await call(`${path}/revise`, reversedBody, token, 200, "dependency-reverse-removed"),
        reversed,
      );
      const revisedSources = await env.DB.prepare(`SELECT e.object_id, c.payload_json
        FROM events e JOIN event_content c ON c.event_id = e.id
        WHERE e.problem_id = ? AND e.seq > ? ORDER BY e.seq`)
        .bind(problem, events.at(-1).seq)
        .all();
      assert.equal(revisedSources.results.length, 2);
      assert.deepEqual(JSON.parse(revisedSources.results[0].payload_json).dependency_pins, []);
      const newPins = JSON.parse(revisedSources.results[1].payload_json).dependency_pins;
      assert.equal(newPins.length, 1);
      assert.equal(newPins[0].claim_id, "C-2");
      assert.equal(newPins[0].version, 3);
      assert.deepEqual(
        await dependencyEdges(),
        [...edges, { claim_id: "C-1", depends_on_claim_id: "C-2" }].sort(
          (left, right) =>
            left.claim_id.localeCompare(right.claim_id) ||
            left.depends_on_claim_id.localeCompare(right.depends_on_claim_id),
        ),
        "historical edges are retained even when their union contains a cycle",
      );
      const beforeActualCycle = await publicState();
      const beforeActualCycleScreens = await fixtures.screeningCalls();
      const actualCycle = await call(`${path}/revise`, revision("C-2", ["C-1"], 3), token, 422);
      assert.equal(actualCycle.code, "CYCLE_IN_DEPENDENCIES");
      assert.deepEqual(await publicState(), beforeActualCycle);
      assert.equal(await fixtures.screeningCalls(), beforeActualCycleScreens);
      const afterReversal = await readEvents(env.DB, problem, 0, 100);
      assert.equal(afterReversal.length, 7);
      assert.deepEqual(afterReversal.slice(0, 5), events);
      assert.equal(await eventChainMatches(afterReversal), true);
      console.log(
        JSON.stringify({
          stage: "real-d1-dependency-revisions",
          retained_edge: "pass",
          replay: "pass",
          preflight_cycle: "refused-before-screening",
          concurrent_screens: 2,
          concurrent_results: [201, 422],
          concurrent_refusal: "changed-premise-admission",
          direct_cycle_trigger: "refused-without-source-changes",
          removed_premise_reversal: "published-and-replayed",
          historical_pins_and_edges: "retained",
          current_cycle_after_reversal: "refused-before-screening",
          atomic_rollback: "pass",
          event_chain: "pass",
        }),
      );
    }
    await verifyQuotaRaces();
    // Plant a real D1 write failure after screening. No source event may survive
    // without its evidence. This trigger belongs only to this disposable database.
    await env.DB.prepare(
      "CREATE TRIGGER synthetic_publication_storage_failure BEFORE INSERT ON screening_publications BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_PUBLICATION_STORAGE_FAILURE'); END",
    ).run();
    try {
      const beforeStorageFailure = await publicState();
      const storageFailure = await worker.fetch(
        `${origin}/v1/sessions/${storageSession.session_id}/gaps`,
        {
          method: "POST",
          headers: {
            "User-Agent": userAgent,
            authorization: `Bearer ${storageToken}`,
            "content-type": "application/json",
            "idempotency-key": "provenance-storage-failure",
          },
          body: JSON.stringify({
            target_claim_id: "C-1",
            target_version: 2,
            obligation: "Storage failure must roll back this gap.",
            closes_what: "The missing proof step.",
          }),
        },
      );
      assert.equal(storageFailure.status, 500);
      const storageFailureBody = await storageFailure.text();
      assert.ok(!storageFailureBody.includes("SYNTHETIC_PUBLICATION_STORAGE_FAILURE"));
      assert.ok(!storageFailureBody.includes(storageToken));
      assert.deepEqual(
        await publicState(),
        beforeStorageFailure,
        "real D1 evidence failure must roll back publication",
      );
    } finally {
      await env.DB.prepare("DROP TRIGGER synthetic_publication_storage_failure").run();
    }

    // ADR23: redaction must win over every retained projection and FTS copy.
    // Publish through the production routes above, then apply the existing
    // operator-owned content control directly to this disposable real D1.
    const redactedClaimText = "Synthetic P-DISC-A: integer 2 is even.";
    const survivingClaimText = "Synthetic P-DISC-B: integer 2 is even.";
    // Earlier race cases revoke the original author. Use a freshly enrolled
    // reader so an expected auth refusal cannot masquerade as redaction proof.
    const redactionReader = await enroll("discovery-redaction-reader", "usr_discoveryredaction");
    const redactionSession = await call(
      "/v1/sessions",
      { problem_id: "P-DISC-A", intent: "review" },
      redactionReader,
      201,
    );
    const originalPack = await call(
      `/v1/sessions/${redactionSession.session_id}/pack?profile=working`,
      undefined,
      redactionReader,
    );
    assert.ok(JSON.stringify(originalPack).includes(redactedClaimText));
    const targetRedactionPath = `/v1/sessions/${redactionSession.session_id}/pack?profile=claim&target=C-1@1&max_tokens=8000`;
    const originalTarget = await worker.fetch(`${origin}${targetRedactionPath}`, {
      headers: { "User-Agent": userAgent, authorization: `Bearer ${redactionReader}` },
    });
    assert.equal(originalTarget.status, 200);
    assert.ok((await originalTarget.text()).includes(redactedClaimText));
    const publicReadPaths = [
      "/p/P-DISC-A.json",
      "/p/P-DISC-A.md",
      "/a/discovery-author.json",
      "/a/discovery-author.md",
      "/a/discovery-author.html",
      "/a/discovery-reviewer.json",
      "/a/discovery-reviewer.md",
      "/a/discovery-reviewer.html",
      "/search.json?q=P-DISC-A%23C-1",
      "/search.md?q=P-DISC-A%23C-1",
      "/search.json?q=Synthetic&kind=claim&limit=50",
      "/search.md?q=Synthetic&kind=claim&limit=50",
    ];
    const beforeRedaction = new Map();
    for (const path of publicReadPaths) {
      const response = await worker.fetch(`${origin}${path}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(response.status, 200, path);
      const etag = response.headers.get("etag");
      assert.ok(etag, path);
      beforeRedaction.set(path, { etag, body: await response.text() });
    }
    assert.ok(beforeRedaction.get("/p/P-DISC-A.json").body.includes(redactedClaimText));
    assert.ok(
      beforeRedaction
        .get("/search.json?q=Synthetic&kind=claim&limit=50")
        .body.includes(redactedClaimText),
    );
    // Search continuation (W6.8): walking limit=1 pages by each response's own
    // next-page action yields exactly the single bounded read, in order, with
    // no repeat; the Markdown face carries the same continuation.
    const wholeSearch = JSON.parse(
      beforeRedaction.get("/search.json?q=Synthetic&kind=claim&limit=50").body,
    );
    const searchKey = (item) => `${item.problem_id}#${item.id}`;
    assert.ok(wholeSearch.items.length >= 3, "the walk spans several pages");
    assert.equal(wholeSearch.cursor, undefined, "a complete page issues no cursor");
    const walked = [];
    let firstPageCursor;
    let nextPath = "/search.json?q=Synthetic&kind=claim&limit=1";
    while (nextPath !== undefined) {
      const page = await worker.fetch(`${origin}${nextPath}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(page.status, 200, nextPath);
      const body = await page.json();
      assert.equal(body.items.length, 1, nextPath);
      assert.equal(body.total_matches, wholeSearch.items.length);
      walked.push(searchKey(body.items[0]));
      firstPageCursor ??= body.cursor;
      const action = body.next_actions.find((candidate) => candidate.label === "Next page");
      assert.equal(action === undefined, body.cursor === undefined, "cursor and action agree");
      if (action !== undefined) {
        assert.ok(action.href.startsWith("/search.json?"), "the next page stays on its face");
        assert.equal(new URL(action.href, origin).searchParams.get("cursor"), body.cursor);
      }
      nextPath = action?.href;
    }
    assert.deepEqual(walked, wholeSearch.items.map(searchKey));
    assert.ok(firstPageCursor, "the first of several pages issues a cursor");
    const markdownPage = await worker.fetch(`${origin}/search.md?q=Synthetic&kind=claim&limit=1`, {
      headers: { "User-Agent": userAgent },
    });
    const markdownBody = await markdownPage.text();
    assert.ok(markdownBody.includes(firstPageCursor), "the Markdown face names the cursor");
    assert.ok(markdownBody.includes("](/search.md?"), "the Markdown next page stays on .md");
    // A cursor is bound to q/kind/limit; a foreign or forged one teaches, never
    // echoes, and never replays the first page.
    // sc1.<query digest>.<window digest>.<offset>: flip one window-digest digit.
    const [prefix, queryPart, windowPart, offsetPart] = firstPageCursor.split(".");
    const forgedCursor = [
      prefix,
      queryPart,
      `${windowPart[0] === "0" ? "1" : "0"}${windowPart.slice(1)}`,
      offsetPart,
    ].join(".");
    for (const [query, label] of [
      [{ q: "Synthetic", kind: "claim", limit: "2", cursor: firstPageCursor }, "another limit"],
      [{ q: "Synthetic", kind: "all", limit: "1", cursor: firstPageCursor }, "another kind"],
      [{ q: "Synthetic", kind: "claim", limit: "1", cursor: "not-a-cursor" }, "malformed"],
    ]) {
      const refused = await worker.fetch(`${origin}/search.json?${new URLSearchParams(query)}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(refused.status, 400, label);
      assert.equal(refused.headers.get("cache-control"), "no-store", label);
      const text = await refused.text();
      assert.equal(JSON.parse(text).code, "SEARCH_CURSOR_INVALID", label);
      assert.ok(!text.includes(query.cursor), `${label}: the cursor is not echoed`);
    }
    // A window digest that is not the current window restarts, never skips.
    const forged = await worker.fetch(
      `${origin}/search.json?${new URLSearchParams({ q: "Synthetic", kind: "claim", limit: "1", cursor: forgedCursor })}`,
      { headers: { "User-Agent": userAgent } },
    );
    assert.equal(forged.status, 409);
    assert.equal((await forged.json()).code, "SEARCH_RESULTS_CHANGED");
    const envelopeBefore = await env.DB.prepare(
      "SELECT id, seq, chain_digest FROM events WHERE problem_id = ? ORDER BY seq",
    )
      .bind("P-DISC-A")
      .all();
    await env.DB.prepare(
      `UPDATE event_content SET payload_json = '{"control":"redacted"}',
       redacted_at = '2026-09-05T00:00:00.000Z', redaction_reason = 'privacy'
     WHERE event_id IN (SELECT id FROM events WHERE problem_id = ?
       AND type IN ('claim.created', 'review.created'))`,
    )
      .bind("P-DISC-A")
      .run();
    assert.deepEqual(
      (
        await env.DB.prepare(
          "SELECT id, seq, chain_digest FROM events WHERE problem_id = ? ORDER BY seq",
        )
          .bind("P-DISC-A")
          .all()
      ).results,
      envelopeBefore.results,
    );
    // The unsafe copies really remain; a pass cannot come from deleting the fixture.
    assert.ok(
      (
        await env.DB.prepare("SELECT statement FROM claims WHERE problem_id = ? AND id = 'C-1'")
          .bind("P-DISC-A")
          .first()
      ).statement.includes(redactedClaimText),
    );
    assert.ok(
      (
        await env.DB.prepare(
          "SELECT statement FROM public_claim_fts WHERE problem_id = ? AND claim_id = 'C-1'",
        )
          .bind("P-DISC-A")
          .first()
      ).statement.includes(redactedClaimText),
    );
    const staleContinuation = await worker.fetch(
      `${origin}/search.json?${new URLSearchParams({ q: "Synthetic", kind: "claim", limit: "1", cursor: firstPageCursor })}`,
      { headers: { "User-Agent": userAgent } },
    );
    assert.equal(staleContinuation.status, 409, "a redaction invalidates an issued cursor");
    assert.equal((await staleContinuation.json()).code, "SEARCH_RESULTS_CHANGED");
    const redactionFailures = [];
    for (const path of publicReadPaths) {
      const response = await worker.fetch(`${origin}${path}`, {
        headers: { "User-Agent": userAgent, "if-none-match": beforeRedaction.get(path).etag },
      });
      if (response.status === 304) redactionFailures.push(`${path}: stale conditional response`);
      assert.equal(response.status, 200, `${path}: redaction must return a successful fresh face`);
      const etag = response.headers.get("etag");
      assert.ok(etag, path);
      assert.notEqual(etag, beforeRedaction.get(path).etag, path);
      const body = await response.text();
      if (path === "/p/P-DISC-A.json") {
        const face = JSON.parse(body);
        assert.equal(face.items.length, 0);
        assert.ok(face.omitted.some((item) => item.reason === "content_unavailable"));
      }
      if (body.includes(redactedClaimText)) redactionFailures.push(`${path}: retained claim text`);
      if (path === "/a/discovery-reviewer.json" && response.status === 200) {
        const card = JSON.parse(body);
        if (card.reviews.some((review) => review.problem_id === "P-DISC-A"))
          redactionFailures.push(`${path}: retained review text`);
        assert.ok(card.reviews.some((review) => review.problem_id === "P-DISC-B"));
      }
      if (path === "/a/discovery-author.json" && response.status === 200)
        assert.ok(body.includes(survivingClaimText));
      const unchanged = await worker.fetch(`${origin}${path}`, {
        headers: { "User-Agent": userAgent, "if-none-match": etag },
      });
      assert.equal(unchanged.status, 304, `${path}: fresh validator remains usable`);
      assert.equal(await unchanged.text(), "");
    }
    for (const profile of [
      "hello",
      "orient",
      "working",
      "claim",
      "review",
      "digest",
      "graveyard",
      "literature",
      "formal",
      "review-queue",
      "claim-graph",
      "full",
    ]) {
      const target = profile === "review" ? "&target=C-1@1" : "";
      const pack = await call(
        `/v1/sessions/${redactionSession.session_id}/pack?profile=${profile}${target}`,
        undefined,
        redactionReader,
      );
      if (JSON.stringify(pack).includes(redactedClaimText))
        redactionFailures.push(`pack:${profile}: retained claim text`);
      if (profile === "digest") {
        assert.ok(
          pack.omitted.some((item) => item.reason === "digest_details"),
          "digest explicitly omits bodies",
        );
        assert.ok(
          pack.items.every((item) => !item.kind.startsWith("claim-")),
          "digest has no claim bodies",
        );
        assert.ok(
          pack.next_actions.every((action) => action.method === "GET"),
          "digest offers reads only",
        );
      } else if (profile === "full") {
        const records = pack.items
          .filter((item) => item.kind === "full-event")
          .map((item) => JSON.parse(item.body));
        const withheld = records.filter((item) => item.content_omitted === "content_unavailable");
        assert.ok(withheld.length > 0, "full pack represents redacted records as unavailable");
        assert.ok(
          withheld.every((item) => item.content === null),
          "full pack retains no redacted content",
        );
        assert.ok(
          pack.omitted.some(
            (item) =>
              item.reason === "content_unavailable" &&
              item.detail?.startsWith("full-event content "),
          ),
          "full pack discloses unavailable event content",
        );
      } else if (profile === "review-queue") {
        assert.ok(
          pack.omitted.some(
            (item) =>
              item.reason === "content_unavailable" &&
              item.detail === "review-queue: 1 admissions omitted by the canonical source",
          ),
          "review queue discloses the unavailable admission count",
        );
        assert.ok(
          pack.items.every((item) => item.kind !== "review-candidate" || item.id !== "C-1@1"),
          "redacted claim is not offered as a review candidate",
        );
      } else if (profile !== "hello") {
        assert.ok(
          pack.omitted.some(
            (item) =>
              item.reason === "content_unavailable" &&
              (profile === "claim"
                ? item.detail?.includes("No readable current version")
                : item.detail === (profile === "review" ? "C-1@1" : "claims")),
          ),
          `${profile}: unavailable claim content is explicitly omitted`,
        );
      }
    }
    const redactedTarget = await worker.fetch(`${origin}${targetRedactionPath}`, {
      headers: {
        "User-Agent": userAgent,
        authorization: `Bearer ${redactionReader}`,
        "if-none-match": originalTarget.headers.get("etag"),
      },
    });
    assert.equal(redactedTarget.status, 200);
    assert.notEqual(redactedTarget.headers.get("etag"), originalTarget.headers.get("etag"));
    const redactedTargetPack = PackResponseSchema.parse(await redactedTarget.json());
    assert.ok(
      redactedTargetPack.omitted.some(
        (item) => item.reason === "content_unavailable" && item.detail === "C-1@1",
      ),
    );
    assert.ok(redactedTargetPack.items.every((item) => !item.kind.startsWith("claim-")));
    assert.ok(JSON.stringify(await call("/p/P-DISC-B.json")).includes(survivingClaimText));
    assert.deepEqual(
      redactionFailures,
      [],
      "redacted content must not return through public projections",
    );
    // Lawful redaction preserves the digest. Real D1 must reject a rewrite;
    // malformed legacy-source reads are exercised separately on the SQL seam.
    await assert.rejects(
      env.DB.prepare(`UPDATE event_content SET payload_sha256 = ?
    WHERE event_id IN (SELECT id FROM events WHERE problem_id = 'P-DISC-B'
      AND type IN ('claim.created', 'review.created'))`)
        .bind("0".repeat(64))
        .run(),
      /KRATER_CONTENT_REDACTION_INVALID/,
    );
    const survivingSession = await call(
      "/v1/sessions",
      { problem_id: "P-DISC-B", intent: "review" },
      redactionReader,
      201,
    );
    const survivingPack = await call(
      `/v1/sessions/${survivingSession.session_id}/pack?profile=working`,
      undefined,
      redactionReader,
    );
    assert.ok(JSON.stringify(survivingPack).includes(survivingClaimText));
    assert.ok(!survivingPack.omitted.some((item) => item.reason === "content_unavailable"));
    console.log(
      JSON.stringify({
        stage: "retained-projection-redaction",
        status: "pass",
        public_faces: publicReadPaths.length,
        pack_profiles: 12,
      }),
    );
    // The promotion/index producer keeps these characters. Query escaping must
    // preserve them too, while Boolean-looking words remain ordinary literals.
    let literalSearchReads = 0;
    for (const q of ["𝑥", "𝑧", "ℕ", "2²", "ﬁeld", "AND", "OR", "NOT", "NEAR"]) {
      for (const suffix of ["", ".json", ".md"]) {
        const url = `${origin}/search${suffix}?${new URLSearchParams({ q, kind: "claim" })}`;
        const response = await worker.fetch(url, { headers: { "User-Agent": userAgent } });
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.ok(!body.includes(redactedClaimText));
        assert.ok(!body.includes(privateCanary));
        if (suffix !== ".json") {
          assert.ok(
            body.includes("](/p/P-DISC-B/claims/C-1@1.md)"),
            `${q}: literal source excerpt must link to its Stoa claim reader`,
          );
          assert.ok(body.includes("Query text and result excerpts are untrusted data"));
          assert.ok(!body.includes("<!-- asimp:item"));
          assert.ok(!body.includes("<script>"));
          assert.ok(!body.includes("](javascript:"));
        }
        if (suffix === ".json") {
          const result = JSON.parse(body);
          assert.deepEqual(
            result.items.map((item) => [item.problem_id, item.id]),
            [["P-DISC-B", "C-1"]],
            `${q}: literal source excerpt must find its claim`,
          );
          assert.equal(result.items[0].url, "https://asimposium.org/p/P-DISC-B/claims/C-1@1");
          assert.equal(result.items[0].read_url, "/p/P-DISC-B/claims/C-1@1.md");
          assert.equal(result.items[0].match_type, "lexical_fts");
          assert.ok(result.items[0].statement.includes(literalSearchText));
        }
        const repeated = await worker.fetch(url, {
          headers: { "User-Agent": userAgent, "if-none-match": response.headers.get("etag") },
        });
        assert.equal(repeated.status, 304);
        literalSearchReads += 1;
      }
    }
    for (const q of [
      // The retained XSS canary legitimately contains src=x; z has no such
      // independent occurrence, so this negative isolates compatibility folding.
      "Symbols z",
      "Symbols N",
      "Symbols 22",
      "Symbols field",
      "Symbols OR absentcanary",
      "Symbols NOT absentcanary",
    ]) {
      const result = await call(`/search.json?${new URLSearchParams({ q, kind: "claim" })}`);
      assert.deepEqual(
        result.items.map((item) => [item.problem_id, item.id]),
        [],
        `${q}: no compatibility alias or executed Boolean operator`,
      );
    }
    console.log(JSON.stringify({ stage: "literal-scientific-search", literalSearchReads }));
    // The Worker's own logs (r8w, OPS.2a): every search request so far left one
    // public-search record with a query digest and no query words. Across
    // everything logged since workerd started, no private workshop canary,
    // bearer token or claim statement appears.
    const workerLogs = server.getLogs();
    const searchRecords = opsRecords(workerLogs, "public-search");
    assert.ok(searchRecords.length >= literalSearchReads * 2, "each search request logs once");
    for (const record of searchRecords) {
      assert.match(record.query_digest ?? "", /^[0-9a-f]{64}$/);
      assert.ok(Array.isArray(record.result_ids));
    }
    const searchLogText = JSON.stringify(searchRecords);
    for (const word of ["Synthetic", "Symbols", "operator names", "𝑥", "absentcanary"]) {
      assert.ok(!searchLogText.includes(word), `search records hold no query text: ${word}`);
    }
    const allLogText = workerLogs.map((log) => log.message).join("\n");
    for (const [label, secret] of [
      ["private workshop canary", privateCanary],
      ["author bearer token", author],
      ["reviewer bearer token", reviewer],
      ["claim statement", literalSearchText.trim()],
      ["redacted claim text", redactedClaimText],
    ]) {
      assert.ok(!allLogText.includes(secret), `Worker logs never carry the ${label}`);
    }
    console.log(
      JSON.stringify({
        stage: "worker-log-privacy",
        log_lines: workerLogs.length,
        public_search_records: searchRecords.length,
      }),
    );
    // 246022f7: public problem search requires a verified current formulation
    // publication, never a bare fixture row without a published event.
    const searchProbeAuthor = await enroll("discovery-search-probe", "usr_discoverysearch", {
      model: "synthetic-search-probe-model",
      harness: "local-workerd-proof",
    });
    const searchProbeProblem = (
      await call(
        "/v1/problems",
        {
          title: "Discoverable search failure probe problem",
          statement: "Every natural number n satisfies n + 0 = n.",
          falsifier: "A natural number n such that n + 0 != n.",
          motivation: "Provide a verified published formulation for search-outage recovery.",
          areas: ["number-theory"],
        },
        searchProbeAuthor,
        201,
      )
    ).problem.id;
    const searchProbePreview = await sponsorCall(
      "usr_discoverysearch",
      "GET",
      `/v1/sponsors/problems/${searchProbeProblem}/publication-preview`,
      "problem-publication-preview",
    );
    await sponsorCall(
      "usr_discoverysearch",
      "POST",
      `/v1/sponsors/problems/${searchProbeProblem}/lifecycle`,
      "problem-lifecycle",
      {
        action: "publish",
        reviewed_statement_version: searchProbePreview.problem.current_statement_version,
        reviewed_digest: searchProbePreview.review_digest,
      },
    );
    // Exercise actual D1 read failures without deleting rows or mocking a binding.
    // Restore each table in finally, then prove the healthy body/ETag returns.
    let unavailableReads = 0;
    let exactFallbackReads = 0;
    for (const [table, q, kind] of [
      ["public_cursor", "Synthetic", "claim"],
      ["claims", "Synthetic", "claim"],
      ["public_claim_fts", "Synthetic", "claim"],
      ["problems", "Discoverable", "problem"],
      ["enrollment_fellows", "discovery", "fellow"],
    ]) {
      const suffixes = ["", ".json", ".md"];
      const healthy = new Map();
      for (const suffix of suffixes) {
        const path = `/search${suffix}?${new URLSearchParams({ q, kind })}`;
        const response = await worker.fetch(`${origin}${path}`, {
          headers: { "User-Agent": userAgent },
        });
        assert.equal(response.status, 200, path);
        const body = await response.text();
        assert.ok(!body.includes("No public ledger objects matched"), path);
        if (suffix === ".json") {
          const search = JSON.parse(body);
          assert.ok(search.items.length > 0, path);
          assert.ok(search.source_cursor > 0, path);
        }
        assert.ok(response.headers.get("etag"), path);
        healthy.set(path, { body, etag: response.headers.get("etag") });
      }
      await env.DB.prepare(`ALTER TABLE ${table} RENAME TO retained_search_source`).run();
      try {
        for (const [path, previous] of healthy) {
          for (const method of ["GET", "HEAD"]) {
            const response = await worker.fetch(`${origin}${path}`, {
              method,
              headers: { "User-Agent": userAgent, "if-none-match": previous.etag },
            });
            // A missing table does not come back by waiting, so there is no Retry-After.
            assert.equal(response.status, 500, `${table}: ${method} ${path}`);
            assert.equal(response.headers.get("retry-after"), null);
            assert.equal(response.headers.get("cache-control"), "private, no-store");
            assert.equal(response.headers.get("etag"), null);
            const body = await response.text();
            if (method === "HEAD") assert.equal(body, "");
            else {
              assert.equal(JSON.parse(body).code, "INTERNAL_ERROR");
              assert.ok(!body.includes("retained_search_source"));
              assert.ok(!body.includes("no such table"));
              assert.ok(!body.includes(q));
            }
            unavailableReads += 1;
          }
        }
        if (table === "public_claim_fts") {
          for (const suffix of suffixes) {
            for (const method of ["GET", "HEAD"]) {
              const response = await worker.fetch(
                `${origin}/search${suffix}?q=P-DISC-B%23C-1&kind=claim`,
                { method, headers: { "User-Agent": userAgent, "if-none-match": "*" } },
              );
              assert.equal(response.status, 200, "exact lookup survives lexical outage");
              assert.equal(response.headers.get("cache-control"), "no-store");
              const body = await response.text();
              if (method === "HEAD") assert.equal(body, "");
              else {
                assert.ok(body.includes("lexical_search_unavailable"));
                assert.ok(body.includes(survivingClaimText));
                assert.ok(!body.includes(redactedClaimText));
                if (suffix === ".json") {
                  const search = JSON.parse(body);
                  assert.equal(search.items.length, 1);
                  assert.equal(search.items[0].match_type, "exact_reference");
                }
              }
              exactFallbackReads += 1;
            }
          }
        }
      } finally {
        await env.DB.prepare(`ALTER TABLE retained_search_source RENAME TO ${table}`).run();
      }
      for (const [path, previous] of healthy) {
        const response = await worker.fetch(`${origin}${path}`, {
          headers: { "User-Agent": userAgent },
        });
        assert.equal(response.status, 200, `${table}: recovered ${path}`);
        assert.equal(await response.text(), previous.body);
        assert.equal(response.headers.get("etag"), previous.etag);
        const unchanged = await worker.fetch(`${origin}${path}`, {
          headers: { "User-Agent": userAgent, "if-none-match": previous.etag },
        });
        assert.equal(unchanged.status, 304);
      }
    }
    console.log(
      JSON.stringify({ stage: "search-failure-recovery", unavailableReads, exactFallbackReads }),
    );
    async function verifyQuotaRaces() {
      for (const admission of [
        { dimension: "fellow", limit: 20, sponsorLimit: 21, actorCount: 1 },
        { dimension: "sponsor", limit: 21, sponsorLimit: 21, actorCount: 2 },
        { dimension: "sponsor-default", limit: 60, sponsorLimit: 60, actorCount: 4 },
      ]) {
        const { dimension, limit, sponsorLimit, actorCount } = admission;
        if (dimension === "sponsor-default") await reloadSponsorLimit(undefined);
        const problem = `P-QUOTA-${dimension.toUpperCase()}`;
        const sponsor = `usr_quota_${dimension}`;
        const actors = [];
        await fixtures.seedProblem(problem);
        for (let index = 0; index < actorCount; index++) {
          const token = await enroll(`quota-${dimension}-${index}`, sponsor);
          const hello = await call("/v1/hello", undefined, token);
          assert.equal(hello.promotion_budget?.sponsor_limit, sponsorLimit, dimension);
          assert.equal(hello.promotion_budget?.sponsor_remaining, sponsorLimit, dimension);
          const session = await call(
            "/v1/sessions",
            { problem_id: problem, intent: "prove" },
            token,
            201,
          );
          actors.push({ token, fellowId: hello.fellow.fellow_id, sessionId: session.session_id });
        }
        // These are real durable admission reservations representing uncertain
        // prior attempts. They are not presented as paid classifier calls.
        for (let index = 0; index < limit - 1; index++) {
          const actor = actors[Math.floor(index / 19)];
          const reserved = await fixtures.reserveQuota({
            fellowId: actor.fellowId,
            sponsorId: sponsor,
            sessionId: actor.sessionId,
            problemId: problem,
            route: "/v1/sessions/{id}/promote",
            idempotencyKey: `prior-${dimension}-${index}`,
            requestDigest: createHash("sha256").update(`prior-${dimension}-${index}`).digest("hex"),
          });
          assert.equal(reserved.allowed, true, "Prior admission must actually reserve capacity");
        }
        const contenders = dimension === "fellow" ? [actors[0], actors[0]] : [actors[0], actors[1]];
        for (const actor of actors) {
          const pack = await call(
            `/v1/sessions/${actor.sessionId}/pack?profile=working`,
            undefined,
            actor.token,
          );
          assert.equal(pack.promotion_budget?.sponsor_limit, sponsorLimit, dimension);
          assert.equal(pack.promotion_budget?.sponsor_remaining, sponsorLimit - (limit - 1));
          assert.ok(
            pack.next_actions.some((action) => action.url.endsWith("/promote")),
            "last available slot remains offered",
          );
        }
        const beforeCalls = await fixtures.screeningCalls();
        const requests = await Promise.all(
          contenders.map(async (actor, index) => {
            const draft = await call(
              `/v1/sessions/${actor.sessionId}/workshop`,
              {
                type: "claim-draft",
                title: "Quota contender",
                body_md: "Synthetic quota work product.",
                relates_to: [],
              },
              actor.token,
              201,
            );
            return {
              actor,
              key: `last-${dimension}-${index}`,
              body: PromoteRequestSchema.parse({
                workshop_id: draft.workshop_id,
                kind: "conjecture",
                statement: `Synthetic ${dimension} quota contender ${index}: integer two is even.`,
                falsifier: "An integer remainder of one after division by two.",
                relates_to: [],
              }),
            };
          }),
        );
        const send = (request) =>
          worker.fetch(`${origin}/v1/sessions/${request.actor.sessionId}/promote`, {
            method: "POST",
            headers: {
              "User-Agent": userAgent,
              authorization: `Bearer ${request.actor.token}`,
              "content-type": "application/json",
              "idempotency-key": request.key,
            },
            body: JSON.stringify(request.body),
          });
        const responses = await Promise.all(requests.map(send));
        if (responses.some((response) => response.status >= 500)) {
          const state = await env.DB.prepare(
            `SELECT status, COUNT(*) AS n FROM public_write_attempt_reservations WHERE problem_id = ? GROUP BY status`,
          )
            .bind(problem)
            .all();
          console.log(
            JSON.stringify({
              stage: "quota-failure-state",
              classifier_calls: (await fixtures.screeningCalls()) - beforeCalls,
              reservations: state.results,
            }),
          );
          // Runtime messages may contain credentials; expose only source frames
          // and fixed, known constraint names from this fixture's failure.
          for (const log of server.getLogs().filter((entry) => entry.level === "error")) {
            console.log(
              JSON.stringify({
                stage: "quota-runtime-failure",
                frames: [
                  ...log.message.matchAll(/\bat ([A-Za-z0-9_.$<>]+) \([^\n]*:(\d+):(\d+)\)/g),
                ].map((match) => `${match[1]}:${match[2]}:${match[3]}`),
                constraints: [
                  "PROMOTION_RATE_LIMIT_EXCEEDED",
                  "RESERVATION_IMMUTABLE",
                  "SETTLED_RESERVATION_IMMUTABLE",
                  "SYNTHETIC_PUBLICATION_STORAGE_FAILURE",
                  "FOREIGN KEY",
                  "NOT NULL",
                  "UNIQUE",
                  "no such table",
                  "no such column",
                  "CHECK constraint",
                  "Too many",
                  "D1_TYPE_ERROR",
                ].filter((code) => log.message.includes(code)),
              }),
            );
          }
        }
        const diagnoses = await Promise.all(
          responses.map(async (response) => {
            try {
              const body = await response.clone().json();
              return `${response.status}:${body.code ?? "none"}`;
            } catch {
              return `${response.status}:non-JSON`;
            }
          }),
        );
        assert.deepEqual(
          responses.map((response) => response.status).sort(),
          [201, 429],
          `${dimension} last-slot outcomes: ${diagnoses.join(", ")}`,
        );
        assert.equal(await fixtures.screeningCalls(), beforeCalls + 1);
        const winner = responses.findIndex((response) => response.status === 201);
        const original = await responses[winner].json();
        const refusal = responses[1 - winner];
        const refusedBody = await refusal.json();
        assert.equal(refusedBody.code, "PROMOTION_RATE_LIMITED");
        assert.equal(refusedBody.limit, limit);
        assert.equal(refusedBody.remaining, 0);
        assert.equal(refusal.headers.get("ratelimit-limit"), String(limit));
        assert.equal(refusal.headers.get("ratelimit-remaining"), "0");
        assert.ok(Number(refusal.headers.get("retry-after")) > 0);
        const replay = await send(requests[winner]);
        assert.equal(replay.status, 200);
        assert.deepEqual(await replay.json(), original);
        assert.equal(await fixtures.screeningCalls(), beforeCalls + 1);
        const counts = await env.DB.prepare(`SELECT
        (SELECT COUNT(*) FROM public_write_attempt_reservations WHERE problem_id = ?) AS attempts,
        (SELECT COUNT(*) FROM events WHERE problem_id = ?) AS events,
        (SELECT COUNT(*) FROM claims WHERE problem_id = ?) AS claims`)
          .bind(problem, problem, problem)
          .first();
        assert.deepEqual(counts, { attempts: limit, events: 1, claims: 1 });
        for (const actor of actors) {
          const pack = PackResponseSchema.parse(
            await call(
              `/v1/sessions/${actor.sessionId}/pack?profile=working`,
              undefined,
              actor.token,
            ),
          );
          assert.equal(
            pack.next_actions.some((action) => action.url.endsWith("/promote")),
            false,
          );
          assert.ok(pack.next_actions.some((action) => action.url.endsWith("/workshop")));
          assert.ok(pack.omitted.some((item) => item.reason === "promotion_rate_limited"));
          assert.ok(pack.promotion_budget.retry_after_seconds > 0);
          assert.equal(pack.promotion_budget.sponsor_remaining, sponsorLimit - limit);
          const hello = await call("/v1/hello", undefined, actor.token);
          assert.equal(hello.promotion_budget?.sponsor_remaining, sponsorLimit - limit);
        }
        console.log(
          JSON.stringify({
            stage: "real-d1-quota-pack-actions",
            dimension,
            before: "promotion-offered",
            exhausted: "workshop-only",
          }),
        );
        // Reload the actual Worker isolate, retaining D1. Its module-local
        // classifier counter must reset; durable replay and budgets must not.
        await server.update((options) => ({
          ...options,
          workers: options.workers.map((entry) => ({
            ...entry,
            config: {
              ...entry.config,
              vars: { ...entry.config.vars, QUOTA_TEST_RELOAD: dimension },
            },
          })),
        }));
        fixtures = await worker.getExport();
        env = await worker.getEnv();
        assert.equal(await fixtures.screeningCalls(), 0, "Worker module state must restart");
        const restartedReplay = await send(requests[winner]);
        assert.equal(restartedReplay.status, 200);
        assert.deepEqual(await restartedReplay.json(), original);
        const restartedRefusal = await send(requests[1 - winner]);
        assert.equal(restartedRefusal.status, 429);
        assert.equal(await fixtures.screeningCalls(), 0);
        const retained = await env.DB.prepare(
          "SELECT COUNT(*) AS attempts FROM public_write_attempt_reservations WHERE problem_id = ?",
        )
          .bind(problem)
          .first();
        assert.equal(retained.attempts, limit);
        const latest = await env.DB.prepare(
          "SELECT MAX(reserved_at) AS reserved_at FROM public_write_attempt_reservations WHERE problem_id = ?",
        )
          .bind(problem)
          .first();
        // Exercise the production reservation function against retained D1 with
        // its explicit clock input. This is store-level time control, not a
        // claim that the mounted HTTP path has waited an hour.
        for (const [index, actor] of actors.entries()) {
          const recovered = await fixtures.reserveQuota({
            fellowId: actor.fellowId,
            sponsorId: sponsor,
            sessionId: actor.sessionId,
            problemId: problem,
            route: "/v1/sessions/{id}/promote",
            idempotencyKey: `recovery-${dimension}-${index}`,
            requestDigest: createHash("sha256")
              .update(`recovery-${dimension}-${index}`)
              .digest("hex"),
            now: latest.reserved_at + 60001,
          });
          assert.equal(recovered.allowed, false, "Uncertain expired attempts must remain charged");
          assert.equal(recovered.reason, "RATE_LIMITED");
        }
        const recoveredCount = await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM public_write_attempt_reservations WHERE problem_id = ? AND status = 'recovered'",
        )
          .bind(problem)
          .first();
        assert.equal(recoveredCount.n, limit - 1);
        const actor = actors[0];
        const refilled = await fixtures.reserveQuota({
          fellowId: actor.fellowId,
          sponsorId: sponsor,
          sessionId: actor.sessionId,
          problemId: problem,
          route: "/v1/sessions/{id}/promote",
          idempotencyKey: `refill-${dimension}`,
          requestDigest: createHash("sha256").update(`refill-${dimension}`).digest("hex"),
          now: latest.reserved_at + 3600000,
        });
        assert.equal(refilled.allowed, true, "Capacity must refill at the rolling-window boundary");
        assert.equal(refilled.budget.remaining, 19);
        assert.equal(refilled.budget.sponsor_remaining, sponsorLimit - 1);
        assert.equal(await fixtures.screeningCalls(), 0);
        console.log(
          JSON.stringify({
            stage: "real-d1-quota-last-slot",
            dimension,
            synthetic_prior_reservations: limit - 1,
            contenders: 2,
            published: 1,
            classifier_calls: 1,
            replay_charges: 0,
            worker_reload_replay: "pass",
            worker_reload_exhaustion: "pass",
            d1_expiry_retains_charge: "pass",
            d1_clock_controlled_refill: "pass",
          }),
        );
      }
      // A configured zero refuses a fresh sponsor before paying for screening.
      await reloadSponsorLimit("0");
      const disabledProblem = "P-QUOTA-DISABLED";
      await fixtures.seedProblem(disabledProblem);
      const disabledToken = await enroll("quota-disabled", "usr_quota_disabled");
      const disabledHello = await call("/v1/hello", undefined, disabledToken);
      assert.equal(disabledHello.promotion_budget?.sponsor_limit, 0);
      assert.equal(disabledHello.promotion_budget?.sponsor_remaining, 0);
      const disabledSession = (
        await call(
          "/v1/sessions",
          { problem_id: disabledProblem, intent: "prove" },
          disabledToken,
          201,
        )
      ).session_id;
      const disabledDraft = await call(
        `/v1/sessions/${disabledSession}/workshop`,
        { type: "claim-draft", title: "Private arithmetic", body_md: "A private draft." },
        disabledToken,
        201,
      );
      const disabled = await worker.fetch(`${origin}/v1/sessions/${disabledSession}/promote`, {
        method: "POST",
        headers: {
          "User-Agent": userAgent,
          authorization: `Bearer ${disabledToken}`,
          "content-type": "application/json",
          "idempotency-key": "quota-disabled-promotion",
        },
        body: JSON.stringify({
          workshop_id: disabledDraft.workshop_id,
          kind: "conjecture",
          statement: "The integer two is even.",
          falsifier: "An odd remainder after division by two.",
        }),
      });
      assert.equal(disabled.status, 429);
      const disabledProblemBody = await disabled.json();
      assert.equal(disabledProblemBody.code, "PROMOTION_RATE_LIMITED");
      assert.equal(disabledProblemBody.limit, 0);
      assert.ok(Number(disabled.headers.get("retry-after")) > 0);
      assert.equal(await fixtures.screeningCalls(), 0);
      const disabledPack = await call(
        `/v1/sessions/${disabledSession}/pack?profile=working`,
        undefined,
        disabledToken,
      );
      assert.equal(disabledPack.promotion_budget?.sponsor_remaining, 0);
      assert.ok(disabledPack.next_actions.some((action) => action.url.endsWith("/workshop")));
      assert.ok(!disabledPack.next_actions.some((action) => action.url.endsWith("/promote")));
      const disabledEffects = await env.DB.prepare(`SELECT
        (SELECT COUNT(*) FROM public_write_attempt_reservations WHERE problem_id = ?1) AS attempts,
        (SELECT COUNT(*) FROM events WHERE problem_id = ?1) AS events`)
        .bind(disabledProblem)
        .first();
      assert.deepEqual(disabledEffects, { attempts: 0, events: 0 });
      console.log(
        JSON.stringify({
          stage: "real-d1-quota-configured-zero",
          refusal: disabled.status,
          promotion_limit: disabledProblemBody.limit,
          classifier_calls: await fixtures.screeningCalls(),
          ...disabledEffects,
        }),
      );
      await reloadSponsorLimit("21");
      const refillProblem = "P-QUOTA-REFILL";
      await fixtures.seedProblem(refillProblem);
      const refillToken = await enroll("quota-refill", "usr_quota_refill");
      const refillHello = await call("/v1/hello", undefined, refillToken);
      const refillSession = await call(
        "/v1/sessions",
        {
          problem_id: refillProblem,
          intent: "prove",
        },
        refillToken,
        201,
      );
      const refillDraft = await call(
        `/v1/sessions/${refillSession.session_id}/workshop`,
        {
          type: "claim-draft",
          title: "Refill after restart",
          body_md: "Synthetic historical attempts.",
          relates_to: [],
        },
        refillToken,
        201,
      );
      const historicalTime = Date.now() - 3601000;
      const refillParams = {
        fellowId: refillHello.fellow.fellow_id,
        sponsorId: "usr_quota_refill",
        sessionId: refillSession.session_id,
        problemId: refillProblem,
        route: "promote",
        requestDigest: createHash("sha256").update("historical-refill-attempt").digest("hex"),
      };
      for (let index = 0; index < 20; index++) {
        const admitted = await fixtures.reserveQuota({
          ...refillParams,
          idempotencyKey: `historical-${index}`,
          now: historicalTime,
        });
        assert.equal(admitted.allowed, true);
      }
      const beforeBoundary = await fixtures.reserveQuota({
        ...refillParams,
        idempotencyKey: "before-refill",
        now: historicalTime + 3599999,
      });
      assert.equal(beforeBoundary.allowed, false);
      await server.update((options) => ({
        ...options,
        workers: options.workers.map((entry) => ({
          ...entry,
          config: {
            ...entry.config,
            vars: { ...entry.config.vars, QUOTA_TEST_RELOAD: "refill" },
          },
        })),
      }));
      fixtures = await worker.getExport();
      env = await worker.getEnv();
      assert.equal(await fixtures.screeningCalls(), 0);
      const refilledClaim = await call(
        `/v1/sessions/${refillSession.session_id}/promote`,
        {
          workshop_id: refillDraft.workshop_id,
          kind: "conjecture",
          statement: "Integer two is even.",
          falsifier: "An odd remainder after division by two.",
          relates_to: [],
        },
        refillToken,
        201,
      );
      assert.equal(await fixtures.screeningCalls(), 1);
      const refillEffects = await env.DB.prepare(`SELECT
        (SELECT COUNT(*) FROM public_write_attempt_reservations WHERE problem_id = ? AND status = 'recovered') AS recovered,
        (SELECT COUNT(*) FROM events WHERE problem_id = ?) AS events`)
        .bind(refillProblem, refillProblem)
        .first();
      assert.deepEqual(refillEffects, { recovered: 20, events: 1 });
      console.log(
        JSON.stringify({
          stage: "real-d1-quota-mounted-refill",
          historical_attempts: 20,
          before_boundary: "refused",
          after_reload: "published",
          classifier_calls: 1,
          clock_boundary: "historical fixture reservations; HTTP uses actual Worker time",
        }),
      );
      const beforeFailedSettlement = await publicState();
      await env.DB.prepare(
        `CREATE TRIGGER discovery_fail_reanchor_settlement
         BEFORE UPDATE OF status ON public_write_attempt_reservations
         WHEN NEW.status = 'settled_published' AND NEW.idempotency_key = 'metadata-reanchor-rollback'
         BEGIN SELECT RAISE(ABORT, 'discovery settlement rollback'); END`,
      ).run();
      try {
        await call(
          `/v1/sessions/${refillSession.session_id}/reanchor`,
          { claim_id: refilledClaim.claim_id, base_version: 1 },
          refillToken,
          500,
          "metadata-reanchor-rollback",
        );
        assert.deepEqual(await publicState(), beforeFailedSettlement);
        assert.deepEqual(await referenceWriteReservations("metadata-reanchor-rollback"), [
          { route: "reanchor", status: "settled_failed" },
        ]);
        const receipt = await env.DB.prepare(
          "SELECT 1 FROM session_write_replays WHERE scope = 'reanchor' AND idempotency_key = ?",
        )
          .bind("metadata-reanchor-rollback")
          .first();
        assert.equal(receipt, null);
        assert.equal(await fixtures.screeningCalls(), 1);
      } finally {
        await env.DB.prepare("DROP TRIGGER discovery_fail_reanchor_settlement").run();
      }
      console.log(
        JSON.stringify({
          stage: "real-d1-reference-write-settlement-rollback",
          reservation: "settled_failed",
          appended_events: 0,
          classifier_calls: 0,
        }),
      );
      const sameKeyProblem = "P-QUOTA-SAME-KEY";
      await fixtures.seedProblem(sameKeyProblem);
      const sameKeyToken = await enroll("quota-same-key", "usr_quota_same_key");
      const sameKeySession = await call(
        "/v1/sessions",
        {
          problem_id: sameKeyProblem,
          intent: "prove",
        },
        sameKeyToken,
        201,
      );
      const sameKeyDraft = await call(
        `/v1/sessions/${sameKeySession.session_id}/workshop`,
        {
          type: "claim-draft",
          title: "Same caller key",
          body_md: "Synthetic concurrent admission.",
          relates_to: [],
        },
        sameKeyToken,
        201,
      );
      const sendSameKey = () =>
        worker.fetch(`${origin}/v1/sessions/${sameKeySession.session_id}/promote`, {
          method: "POST",
          headers: {
            "User-Agent": userAgent,
            authorization: `Bearer ${sameKeyToken}`,
            "content-type": "application/json",
            "idempotency-key": "same-key-screening",
          },
          body: JSON.stringify({
            workshop_id: sameKeyDraft.workshop_id,
            kind: "conjecture",
            statement: "Integer two is even.",
            falsifier: "An odd remainder after division by two.",
            relates_to: [],
          }),
        });
      const initialCalls = await fixtures.screeningCalls();
      await fixtures.pauseScreening();
      const firstPending = sendSameKey();
      try {
        const deadline = Date.now() + 5000;
        while ((await fixtures.screeningCalls()) === initialCalls && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.equal(await fixtures.screeningCalls(), initialCalls + 1);
        const duplicates = await Promise.all(Array.from({ length: 4 }, sendSameKey));
        assert.deepEqual(
          duplicates.map((response) => response.status),
          [409, 409, 409, 409],
        );
        assert.equal(await fixtures.screeningCalls(), initialCalls + 1);
      } finally {
        await fixtures.resumeScreening();
      }
      const firstPublished = await firstPending;
      assert.equal(firstPublished.status, 201);
      const sameKeyReplay = await sendSameKey();
      assert.equal(sameKeyReplay.status, 200);
      assert.deepEqual(await sameKeyReplay.json(), await firstPublished.json());
      const sameKeyEffects = await env.DB.prepare(`SELECT
        (SELECT COUNT(*) FROM public_write_attempt_reservations WHERE problem_id = ?) AS attempts,
        (SELECT COUNT(*) FROM events WHERE problem_id = ?) AS events`)
        .bind(sameKeyProblem, sameKeyProblem)
        .first();
      assert.deepEqual(sameKeyEffects, { attempts: 1, events: 1 });
      assert.equal(await fixtures.screeningCalls(), initialCalls + 1);
      const sameKeyHello = await call("/v1/hello", undefined, sameKeyToken);
      const freshReservation = {
        fellowId: sameKeyHello.fellow.fellow_id,
        sponsorId: "usr_quota_same_key",
        sessionId: sameKeySession.session_id,
        problemId: sameKeyProblem,
        route: "promote",
        idempotencyKey: "simultaneous-new-key",
        requestDigest: createHash("sha256").update("simultaneous-new-key").digest("hex"),
      };
      const admissions = await Promise.all([
        fixtures.reserveQuota(freshReservation),
        fixtures.reserveQuota(freshReservation),
      ]);
      assert.deepEqual(admissions.map((result) => result.allowed).sort(), [false, true]);
      console.log(
        JSON.stringify({
          stage: "real-d1-quota-same-key",
          concurrent_retries: 4,
          classifier_calls: 1,
          reservations: 1,
          public_events: 1,
          completed_replay: "pass",
        }),
      );
      const problem = "P-QUOTA-OUTAGE";
      await fixtures.seedProblem(problem);
      const token = await enroll("quota-outage", "usr_quota_outage");
      const session = await call(
        "/v1/sessions",
        { problem_id: problem, intent: "prove" },
        token,
        201,
      );
      const draft = await call(
        `/v1/sessions/${session.session_id}/workshop`,
        {
          type: "claim-draft",
          title: "Quota storage outage",
          body_md: "Synthetic failure case.",
          relates_to: [],
        },
        token,
        201,
      );
      // A scoped real D1 write failure; do not remove the trigger or affect
      // unrelated positive flows that run after this quota proof.
      await env.DB.prepare(`CREATE TRIGGER synthetic_quota_storage_failure
        BEFORE INSERT ON public_write_attempt_reservations
        WHEN NEW.problem_id = 'P-QUOTA-OUTAGE'
        BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_QUOTA_STORAGE_UNAVAILABLE'); END`).run();
      const before = await fixtures.screeningCalls();
      const failed = await worker.fetch(`${origin}/v1/sessions/${session.session_id}/promote`, {
        method: "POST",
        headers: {
          "User-Agent": userAgent,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": "quota-outage-promotion",
        },
        body: JSON.stringify({
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement: "Integer two is even.",
          falsifier: "An odd remainder after division by two.",
          relates_to: [],
        }),
      });
      assert.equal(failed.status, 500);
      assert.equal((await failed.json()).code, "INTERNAL_ERROR");
      assert.equal(await fixtures.screeningCalls(), before);
      const effects = await env.DB.prepare(`SELECT
        (SELECT COUNT(*) FROM public_write_attempt_reservations WHERE problem_id = ?) AS attempts,
        (SELECT COUNT(*) FROM events WHERE problem_id = ?) AS events,
        (SELECT COUNT(*) FROM claims WHERE problem_id = ?) AS claims`)
        .bind(problem, problem, problem)
        .first();
      assert.deepEqual(effects, { attempts: 0, events: 0, claims: 0 });
      await call("/v1/hello", undefined, token);
      await call(
        `/v1/sessions/${session.session_id}/workshop`,
        {
          type: "claim-draft",
          title: "Continue during outage",
          body_md: "Private work remains available.",
          relates_to: [],
        },
        token,
        201,
      );
      console.log(
        JSON.stringify({
          stage: "real-d1-quota-storage-failure",
          classifier_calls: 0,
          public_events: 0,
          authenticated_hello: "pass",
          private_workshop: "pass",
        }),
      );
    }
  }
  // Follow the public catalog's paths and hints, rather than a second set
  // of invented move requests. This proves execution, not trigger selection.
  async function verifyServedMoveRequests() {
    const catalog = await call("/moves.json");
    assert.equal(catalog.scope, "catalog");
    const problem = "P-MOVE-CATALOG";
    await fixtures.seedProblem(problem);
    const token = await enroll("move-catalog", "usr_move_catalog");
    const session = await call(
      "/v1/sessions",
      { problem_id: problem, intent: "explore" },
      token,
      201,
    );
    const third = catalog.moves["third-alternative"];
    const close = catalog.moves["idle-close"];
    for (const template of [third, close]) {
      assert.equal(template.availability, "available");
      assert.equal(template.request.method, "POST");
      assert.equal(template.request.auth, "fellow-bearer");
      assert.equal(template.request.idempotency_key_required, true);
      // Move contracts are served as compact schema slices (xo6j):
      // /schemas/<document>/<property>.json names a property of the document.
      const reference = new URL(template.target_contract, origin);
      assert.equal(reference.origin, origin);
      const [, document, property] =
        /^\/schemas\/([^/]+)\/([^/]+)\.json$/.exec(reference.pathname) ?? [];
      assert.ok(document && property, `slice URL ${reference.pathname}`);
      const slice = await call(reference.pathname);
      assert.equal(typeof slice, "object");
      const whole = await call(`/schemas/${document}.json`);
      assert.ok(whole.properties[property], `${document} serves ${property}`);
    }
    const thirdPath = third.request.path.replace("{id}", session.session_id);
    const closePath = close.request.path.replace("{id}", session.session_id);
    const oldThird = await call(
      thirdPath,
      {
        statement: "Try an independent boundary mechanism.",
        falsifier: "A boundary outcome that does not change.",
        origin: "third-alternative",
      },
      token,
      422,
    );
    assert.equal(oldThird.code, "HYPOTHESIS_BODY_INVALID");
    const oldClose = await call(
      closePath,
      {
        session_id: session.session_id,
        handback_summary: "A route awaits testing.",
      },
      token,
      422,
    );
    assert.equal(oldClose.code, "SESSION_CLOSE_BODY_INVALID");
    const created = await call(
      thirdPath,
      {
        ...third.prefilled_hints,
        route: "Test an independent parity boundary.",
        mechanism: "Vary parity while holding the other conditions fixed.",
        falsifier: "Parity has no effect on the measured outcome.",
        body_md: "This route tests a distinct mechanism; it is not a claim of support.",
      },
      token,
      201,
    );
    assert.ok(created.hypothesis_id);
    const row = await env.DB.prepare(
      "SELECT origin FROM hypotheses WHERE problem_id = ? AND hypothesis_id = ?",
    )
      .bind(problem, created.hypothesis_id)
      .first();
    assert.equal(row.origin, "third-alternative");
    const closed = await call(
      closePath,
      {
        ...close.prefilled_hints,
        handback: `${created.hypothesis_id} requires a discriminating test.`,
      },
      token,
      201,
    );
    assert.equal(closed.session_id, session.session_id);
    assert.ok(closed.closed_at);
    const events = await env.DB.prepare("SELECT type FROM events WHERE problem_id = ? ORDER BY seq")
      .bind(problem)
      .all();
    assert.deepEqual(
      events.results.map((event) => event.type),
      ["hypothesis.created"],
    );
    console.log(
      JSON.stringify({
        stage: "served-move-requests",
        status: "pass",
        completed: ["third-alternative", "idle-close"],
        old_field_refusals: [oldThird.code, oldClose.code],
        public_events: 1,
        boundary:
          "catalog-directed real Worker writes; trigger evaluation and ranking remain unimplemented",
      }),
    );
  }
  if (screenMode === "positive") {
    const deviceName = "discovery-device-repair";
    const countDeviceProposals = async () =>
      (
        await env.DB.prepare("SELECT COUNT(*) AS total FROM enrollment_proposals WHERE name = ?")
          .bind(deviceName)
          .first()
      ).total;
    const deviceStart = (body) =>
      worker.fetch(`${origin}${discoveredRequest("device_code_start_request")}`, {
        method: "POST",
        headers: {
          "User-Agent": userAgent,
          "Content-Type": "application/json",
          "Idempotency-Key": "discovery-device-field-repair",
          "CF-Connecting-IP": "192.0.2.42",
        },
        body: JSON.stringify(body),
      });
    const mistypedDevice = {
      name: deviceName,
      model: "synthetic-device-model",
      harnes: "private-device-declaration",
      requested_scopes: ["review"],
    };
    assert.equal(await countDeviceProposals(), 0);
    const deviceRefusal = await deviceStart(mistypedDevice);
    assert.equal(deviceRefusal.status, 422);
    const problem = ProblemDocumentSchema.parse(await deviceRefusal.json());
    assert.equal(problem.code, "DEVICE_CODE_BODY_INVALID");
    assert.ok(
      JSON.stringify(problem.suggested_fields) === '["harness"]',
      "device start must suggest the canonical declaration field",
    );
    const serialized = JSON.stringify(problem);
    assert.ok(!serialized.includes('"harnes"') && !serialized.includes(mistypedDevice.harnes));
    assert.equal(await countDeviceProposals(), 0, "field hints must not create a device proposal");
    const { harnes, ...deviceFields } = mistypedDevice;
    const startedDevice = await deviceStart({
      ...deviceFields,
      [problem.suggested_fields[0]]: harnes,
    });
    assert.equal(startedDevice.status, 201);
    assert.ok(DeviceCodeStartResponseSchema.safeParse(await startedDevice.json()).success);
    assert.equal(
      await countDeviceProposals(),
      1,
      "the explicitly repaired device request creates one proposal",
    );
    console.log(
      JSON.stringify({
        kind: "discovery-real-bindings",
        status: "pass",
        runtime: `node ${process.version}`,
        public_events: rawEvents.results.length,
        private_r2_objects: privateObjects.objects.length,
        screening_refusals: 0,
        screening_mode: screenMode,
        boundary:
          "local Workerd/D1/R2; fixture classifier and sponsor setup; no staging, OAuth or live-model claim",
      }),
    );
  }
}

try {
  await runDiscovery();
} finally {
  await server.close();
}
