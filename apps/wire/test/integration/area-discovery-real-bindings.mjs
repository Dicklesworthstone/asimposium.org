import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AreaDetailResponseSchema,
  AreasIndexResponseSchema,
  FellowCardResponseSchema,
  ProblemCodeSchema,
  ProblemFaceResponseSchema,
  ProblemsIndexResponseSchema,
} from "@asimposium/contracts";
import { ReviewQueueResponseSchema } from "@asimposium/contracts/review-queue";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

// Actual proposal -> signed sponsor publication -> public discovery on Workerd/D1.
// No Google/browser/staging completion is implied by this local lane.
async function areaDiscoveryJourney({
  call: productionCall,
  enroll,
  sponsorCall,
  reviseStatement,
  operatorCall,
  worker,
  origin,
  userAgent,
  env,
  fixtures,
}) {
  const isProblemIndex = (path) => /^\/problems(?:\.(?:json|md|toon))?(?:\?|$)/.test(path);
  async function indexResponse(path, etag) {
    const deadline = Date.now() + 45_000;
    for (let attempt = 0; attempt <= 16; attempt++) {
      if (attempt > 0)
        assert.ok(
          Date.now() < deadline,
          "Directory ranking catch-up must finish within 45 seconds",
        );
      const response = await worker.fetch(`${origin}${path}`, {
        headers: { "User-Agent": userAgent, ...(etag ? { "if-none-match": etag } : {}) },
      });
      // The list is served while a count runs and says so. The checks below are about the
      // finished order, so they wait for an answer without that note.
      const body = response.status === 200 ? await response.clone().text() : "";
      if (!/still being counted|not counted yet/.test(body)) return response;
      assert.ok(
        attempt < 16,
        "Directory ranking must catch up within 16 production recovery ticks",
      );
      assert.ok(Date.now() < deadline, "Directory ranking catch-up must finish within 45 seconds");
      // The 405 explicit scale rows can exceed one bounded GET refresh. Run
      // that same production consumer inside Workerd, without replacing its
      // reader or writing a projection fixture. This does not certify unrelated
      // cron jobs against the synthetic rows. Other HTTP failures stay fatal.
      const tick = await fixtures.refreshProblemNeedsTick();
      assert.equal(tick.enabled, true);
      assert.equal(tick.retry, 0);
      assert.equal(tick.timedOut, false);
      assert.ok(tick.scanned <= 64);
      assert.equal(tick.published + tick.advanced + tick.superseded, tick.scanned);
    }
    assert.fail("Directory ranking remained unavailable");
  }
  const call = async (path, ...args) => {
    if (isProblemIndex(path) && args.every((argument) => argument === undefined)) {
      const response = await indexResponse(path);
      assert.equal(response.status, 200, "The public problem index must remain available");
      return response.json();
    }
    return productionCall(path, ...args);
  };
  const sponsor = "usr_area_discovery";
  const token = await enroll("area-discovery-author", sponsor);
  const proposal = {
    title: "Finite area discovery formulation",
    statement: "Every simple path with n edges has n + 1 vertices.",
    falsifier: "A simple path whose vertex count differs from n + 1.",
    motivation: "Make the exact path convention available to independent reviewers.",
    areas: ["combinatorics", "other-path-enumeration"],
  };
  async function face(path, etag) {
    if (isProblemIndex(path)) return indexResponse(path, etag);
    return worker.fetch(`${origin}${path}`, {
      headers: { "User-Agent": userAgent, ...(etag ? { "if-none-match": etag } : {}) },
    });
  }
  async function publicCursor() {
    const row = await env.DB.prepare(
      "SELECT cursor FROM public_cursor WHERE singleton = 1",
    ).first();
    assert.ok(Number.isSafeInteger(row?.cursor));
    return row.cursor;
  }
  const initial = await face("/areas.json");
  const initialEtag = initial.headers.get("etag");
  const empty = AreasIndexResponseSchema.parse(await initial.json());
  assert.equal(empty.total_problems, 0);

  const created = await call("/v1/problems", proposal, token, 201);
  const problemId = created.problem.id;
  const draft = await call(`/v1/problems/${problemId}`, undefined, token);
  console.log(
    JSON.stringify({ stage: "area-assignment-roundtrip", saved: draft.problem.areas.length }),
  );
  assert.deepEqual(draft.problem.areas, proposal.areas, "Saved assignments must survive a new GET");
  assert.equal(
    (await face("/areas.json", initialEtag)).status,
    304,
    "Private drafts cannot alter public counts or ETags",
  );
  await call("/area/other-path-enumeration.json", undefined, undefined, 404);
  const renamePath = "/v1/operators/areas/rename";
  const renameAction = "operator.area.rename";
  const renameBody = (area, title) => ({
    area_id: area,
    new_title: title,
    reason: "AREA_RENAME_PRIVATE_AUDIT_REASON: reviewed the public taxonomy scope.",
    step_up_authenticated_at: Math.floor(Date.now() / 1000),
  });
  const rename = (body, expected = 200, key) =>
    operatorCall("POST", renamePath, renameAction, body, expected, renamePath, key);
  assert.equal(
    (await rename(renameBody("other-path-enumeration", "Private-only title"), 404)).code,
    "MODERATION_TARGET_NOT_FOUND",
  );
  for (const suffix of ["json", "md"]) {
    const hidden = await face(`/p/${problemId}.${suffix}`);
    const unknown = await face(`/p/P-UNKNOWN.${suffix}`);
    assert.equal(hidden.status, 404);
    assert.equal(await hidden.text(), await unknown.text());
    const publicIndex = await (await face(`/problems.${suffix}`)).text();
    assert.ok(!publicIndex.includes(problemId) && !publicIndex.includes(proposal.title));
  }

  const invalid = await call(
    "/v1/problems",
    { ...proposal, areas: ["not-a-canonical-area"] },
    token,
    422,
  );
  assert.equal(invalid.code, "PROBLEM_PROPOSE_BODY_INVALID");
  assert.equal(invalid.rule, "P3");
  assert.ok(invalid.fix_hint && invalid.schema && invalid.example);
  const schemaPath = new URL(invalid.schema).pathname;
  const schemaResponse = await face(schemaPath);
  assert.equal(schemaResponse.status, 200, "Contract errors must link to a served schema");
  const schema = await schemaResponse.json();
  assert.equal(schema.$id, invalid.schema);
  assert.ok(schema.properties.propose_request && schema.examples.length > 0);

  await sponsorCall(
    sponsor,
    "POST",
    `/v1/sponsors/problems/${problemId}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
  );
  const publishedIndex = ProblemsIndexResponseSchema.parse(await call("/problems.json"));
  const indexedProblem = publishedIndex.problems.find((problem) => problem.id === problemId);
  assert.equal(
    indexedProblem.title,
    proposal.title,
    "The public index must return the saved title",
  );
  assert.equal(indexedProblem.status, "sharpening");
  assert.ok(!publishedIndex.omitted.some((note) => note.includes("land with")));
  const indexEtags = new Map();
  for (const suffix of ["json", "md"]) {
    const response = await face(`/problems.${suffix}`);
    const body = await response.text();
    assert.ok(body.includes(proposal.title) && body.includes("sharpening"));
    indexEtags.set(suffix, response.headers.get("etag"));
    assert.equal((await face(`/problems.${suffix}`, indexEtags.get(suffix))).status, 304);
  }
  const reviewer = await enroll("index-independent-reviewer", "usr_index_reviewer");
  const reviewSession = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "review" },
    reviewer,
    201,
  );
  await call(
    `/v1/problems/${problemId}/statement-review`,
    {
      verdict: "statement-clear",
      basis: "The finite path domain and vertex-count counterexample are explicit.",
      session_id: reviewSession.session_id,
      statement_version: 1,
    },
    reviewer,
  );
  for (const suffix of ["json", "md"]) {
    const path = `/problems.${suffix}`;
    const response = await face(path, indexEtags.get(suffix));
    assert.equal(response.status, 200, "An independent review must invalidate the lifecycle index");
    assert.ok((await response.text()).includes("active"));
    const currentTag = response.headers.get("etag");
    assert.ok(currentTag && currentTag !== indexEtags.get(suffix));
    assert.equal((await face(path, currentTag)).status, 304);
    const head = await worker.fetch(`${origin}${path}`, {
      method: "HEAD",
      headers: { "User-Agent": userAgent },
    });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("etag"), currentTag);
    assert.equal(await head.text(), "");
  }
  const index = AreasIndexResponseSchema.parse(await call("/areas.json"));
  assert.equal(index.total_problems, 1);
  assert.equal(index.total_areas, 17);
  assert.equal(index.areas.find((area) => area.slug === "combinatorics").problem_count, 1);
  assert.equal(index.areas.find((area) => area.slug === "other-path-enumeration").problem_count, 1);
  assert.ok(index.areas.every((area) => area.active_needs.length === 0));
  assert.equal((await face("/areas.json", initialEtag)).status, 200);
  const detail = AreaDetailResponseSchema.parse(await call("/area/combinatorics.json"));
  const scienceBeforeRename = JSON.stringify(
    (await env.DB.prepare("SELECT * FROM events ORDER BY problem_id, seq").all()).results,
  );
  const renamePaths = [
    "/areas.json",
    "/areas.md",
    "/area/other-path-enumeration.json",
    "/area/other-path-enumeration.md",
  ];
  const renameEtags = new Map();
  for (const path of renamePaths) renameEtags.set(path, (await face(path)).headers.get("etag"));
  const intent = renameBody("other-path-enumeration", "Finite Path Enumeration");
  const accepted = await rename(intent, 200, "area-rename-first");
  assert.equal(accepted.new_title, intent.new_title);
  const renamed = AreaDetailResponseSchema.parse(await call("/area/other-path-enumeration.json"));
  assert.equal(renamed.area.slug, intent.area_id);
  assert.equal(renamed.area.label, intent.new_title);
  assert.equal(renamed.area.label_change.event_id, accepted.audit_event_id);
  assert.equal(renamed.problems[0].id, problemId);
  for (const path of renamePaths) {
    const response = await face(path, renameEtags.get(path));
    assert.equal(response.status, 200, "A durable rename must invalidate every area face");
    const raw = await response.text();
    assert.ok(raw.includes(intent.new_title) && raw.includes(accepted.audit_event_id));
    assert.ok(
      !raw.includes("AREA_RENAME_PRIVATE_AUDIT_REASON") && !raw.includes("usr_local_operator"),
    );
    assert.ok(!raw.includes("pending review") || path.startsWith("/areas."));
    assert.equal((await face(path, response.headers.get("etag"))).status, 304);
  }
  const next = await rename(renameBody(intent.area_id, "Reviewed Path Enumeration"));
  assert.notEqual(next.audit_event_id, accepted.audit_event_id);
  assert.deepEqual(
    await rename(
      { ...intent, step_up_authenticated_at: Math.floor(Date.now() / 1000) },
      200,
      "area-rename-first",
    ),
    accepted,
  );
  assert.equal(
    (await call(`/area/${intent.area_id}.json`)).area.label,
    next.new_title,
    "An old receipt never reverts a later rename",
  );
  assert.equal(
    (await rename({ ...intent, new_title: "Different intent" }, 409, "area-rename-first")).code,
    "IDEMPOTENCY_CONFLICT",
  );
  assert.equal(
    (await rename(renameBody(intent.area_id, next.new_title), 409)).code,
    "MODERATION_STATE_CONFLICT",
  );
  assert.equal(
    (await rename(renameBody("other-unknown-taxonomy", "Unknown area"), 404)).code,
    "MODERATION_TARGET_NOT_FOUND",
  );
  for (const offset of [-901, 60])
    assert.equal(
      (
        await rename(
          { ...intent, step_up_authenticated_at: Math.floor(Date.now() / 1000) + offset },
          403,
        )
      ).code,
      "STEP_UP_REQUIRED",
    );
  const malformed = await rename({ ...intent, new_title: "  " }, 422);
  assert.equal(malformed.code, "SCHEMA_INVALID");
  assert.ok(malformed.rule && malformed.fix_hint && malformed.schema && malformed.example);
  assert.ok(
    (await (await face(new URL(malformed.schema).pathname)).json()).properties.area_rename_request,
  );
  await call(renamePath, intent, token, 403);
  await rename(renameBody("algebra", "Algebra and Representations"));
  assert.equal((await call("/area/algebra.json")).area.label, "Algebra and Representations");
  const eventCount = async () =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM area_rename_events").first()).n;
  const beforeRace = await eventCount();
  const raced = await Promise.all([
    rename(renameBody(intent.area_id, "First concurrent path label"), [200, 409]),
    rename(renameBody(intent.area_id, "Second concurrent path label"), [200, 409]),
  ]);
  const raceSuccesses = raced.filter((result) => result.ok === true).length;
  assert.ok(raceSuccesses >= 1 && raceSuccesses <= 2);
  assert.equal(
    await eventCount(),
    beforeRace + raceSuccesses,
    "Each success has exactly one durable event",
  );
  const chain = (
    await env.DB.prepare(
      "SELECT event_id, seq, previous_event_id FROM area_rename_events WHERE area_slug = ? ORDER BY seq",
    )
      .bind(intent.area_id)
      .all()
  ).results;
  chain.forEach((event, index) => {
    assert.equal(event.seq, index + 1);
    assert.equal(event.previous_event_id, chain[index - 1]?.event_id ?? null);
  });
  // Fail the real audit trigger: the title/event/receipt must roll back together.
  await env.DB.prepare("CREATE TABLE area_rename_lane_fault (enabled INTEGER NOT NULL)").run();
  await env.DB.prepare("INSERT INTO area_rename_lane_fault VALUES (1)").run();
  await env.DB.prepare(`CREATE TRIGGER area_rename_lane_audit_failure BEFORE INSERT ON operator_audit
    WHEN NEW.action = 'area.rename' AND (SELECT enabled FROM area_rename_lane_fault) = 1
    BEGIN SELECT RAISE(ABORT, 'AREA_RENAME_NATIVE_AUDIT_FAULT'); END`).run();
  const faultIntent = renameBody(intent.area_id, "Recovered atomic path label");
  const beforeFault = await eventCount();
  const titleBeforeFault = (await call(`/area/${intent.area_id}.json`)).area.label;
  await rename(faultIntent, 500, "area-rename-atomic-fault");
  assert.equal(await eventCount(), beforeFault);
  assert.equal((await call(`/area/${intent.area_id}.json`)).area.label, titleBeforeFault);
  await env.DB.prepare("UPDATE area_rename_lane_fault SET enabled = 0").run();
  const recovered = await rename(faultIntent, 200, "area-rename-atomic-fault");
  assert.equal(await eventCount(), beforeFault + 1);
  assert.equal(
    (
      await env.DB.prepare("SELECT reason FROM operator_audit WHERE event_id = ?")
        .bind(recovered.audit_event_id)
        .first()
    ).reason,
    faultIntent.reason,
  );
  await assert.rejects(
    env.DB.prepare("UPDATE area_rename_events SET new_title = 'forged' WHERE event_id = ?")
      .bind(recovered.audit_event_id)
      .run(),
    /AREA_RENAME_APPEND_ONLY/,
  );
  const hideArea = (action) =>
    operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: problemId,
      target_kind: "problem",
      action,
      reason: "Check renamed custom taxonomy visibility against current public authority.",
    });
  await hideArea("hide");
  await call(`/area/${intent.area_id}.json`, undefined, undefined, 404);
  assert.ok(!(await call("/areas.json")).areas.some((area) => area.slug === intent.area_id));
  assert.equal(
    (await rename(renameBody(intent.area_id, "Hidden-only renamed area"), 404)).code,
    "MODERATION_TARGET_NOT_FOUND",
  );
  assert.deepEqual(
    await rename(intent, 200, "area-rename-first"),
    accepted,
    "Receipt recovery precedes current custom-area visibility",
  );
  await hideArea("restore");
  assert.equal((await call(`/area/${intent.area_id}.json`)).area.label, recovered.new_title);
  assert.equal(
    JSON.stringify(
      (await env.DB.prepare("SELECT * FROM events ORDER BY problem_id, seq").all()).results,
    ),
    scienceBeforeRename,
  );
  assert.deepEqual(
    (await call(`/v1/problems/${problemId}`, undefined, token)).problem.areas,
    proposal.areas,
  );
  console.log(
    JSON.stringify({
      stage: "area-renames",
      status: "pass",
      replay: true,
      atomic_audit: true,
      private_taxonomy_excluded: true,
    }),
  );
  assert.equal(detail.area.problem_count, 1);
  assert.equal(detail.problems[0].id, problemId);
  assert.equal(detail.problems[0].title, proposal.title);
  assert.equal(detail.problems[0].preamble, proposal.statement);
  assert.equal(detail.problems[0].falsifier_present, true);
  assert.deepEqual(detail.problems[0].needs, []);
  assert.ok(detail.omitted.some((item) => item.includes("eligibility are unavailable")));
  assert.deepEqual((await call(`/v1/problems/${problemId}`)).problem.areas, proposal.areas);

  async function assertFormulation(version, statement) {
    const digest = ProblemFaceResponseSchema.parse(await call(`/p/${problemId}.json`));
    const fields = {
      title: proposal.title,
      statement,
      falsifier: proposal.falsifier,
      motivation: proposal.motivation,
    };
    assert.equal(digest.items.filter((item) => item.kind === "claim").length, 0);
    for (const [field, body] of Object.entries(fields)) {
      const item = digest.items.find((entry) => entry.kind === `problem-${field}`);
      assert.ok(item, `Published problem digest must contain ${field}`);
      assert.equal(item.id, `S@${version}-${field}`);
      assert.equal(item.body, body);
      assert.equal(item.untrusted, true);
    }
    assert.ok(
      digest.next_actions.some(
        (action) =>
          action.url ===
          `/p/${encodeURIComponent(problemId)}/statements/${version}.json?through=${digest.cursor}`,
      ),
    );
    return digest;
  }
  await assertFormulation(1, proposal.statement);
  const digestEtags = new Map();
  for (const suffix of ["json", "md"]) {
    const response = await face(`/p/${problemId}.${suffix}`);
    const body = await response.text();
    assert.ok(Buffer.byteLength(body) <= 16_000);
    assert.ok(body.includes(proposal.statement) && body.includes(proposal.falsifier));
    digestEtags.set(suffix, response.headers.get("etag"));
    assert.equal((await face(`/p/${problemId}.${suffix}`, digestEtags.get(suffix))).status, 304);
  }

  const etags = new Map();
  for (const suffix of ["json", "md", "html"]) {
    const path = `/area/combinatorics.${suffix}`;
    const response = await face(path);
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.ok(body.includes(proposal.statement) && body.includes(proposal.title));
    assert.ok(!body.includes(token));
    const etag = response.headers.get("etag");
    assert.ok(etag);
    etags.set(suffix, etag);
    assert.equal((await face(path, etag)).status, 304);
  }
  assert.equal(new Set(etags.values()).size, 3);

  const revisedStatement =
    "Every nonempty simple path with n edges has exactly n + 1 distinct vertices.";
  await reviseStatement(problemId, sponsor, token, {
    action: "revise-statement",
    statement: revisedStatement,
    falsifier: proposal.falsifier,
    motivation: proposal.motivation,
  });
  for (const suffix of ["json", "md", "html"]) {
    const response = await face(`/area/combinatorics.${suffix}`, etags.get(suffix));
    assert.equal(response.status, 200, "Statement revisions invalidate every face");
    assert.ok((await response.text()).includes(revisedStatement));
  }
  await assertFormulation(2, revisedStatement);
  for (const suffix of ["json", "md"]) {
    const response = await face(`/p/${problemId}.${suffix}`, digestEtags.get(suffix));
    assert.equal(response.status, 200, "Formulation revisions invalidate the problem digest");
    const body = await response.text();
    assert.ok(body.includes(revisedStatement));
    assert.ok(!body.includes(proposal.statement));
  }

  // Real publication drives existing area chips; private work must neither
  // enter the sample nor invalidate public face validators.
  const needPaths = [
    "/areas.json",
    "/areas.md",
    "/areas.html",
    "/area/combinatorics.json",
    "/area/combinatorics.md",
    "/area/combinatorics.html",
  ];
  const needEtags = new Map();
  for (const path of needPaths) needEtags.set(path, (await face(path)).headers.get("etag"));
  const authorSession = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "prove" },
    token,
    201,
  );
  const sessionPath = `/v1/sessions/${authorSession.session_id}`;
  const privateCanary = "AREA-NEEDS-PRIVATE-WORKSHOP-CANARY";
  const needDraft = await call(
    `${sessionPath}/workshop`,
    {
      type: "claim-draft",
      title: "Finite path claim notes",
      body_md: privateCanary,
    },
    token,
    201,
  );
  for (const path of needPaths) {
    assert.equal(
      (await face(path, needEtags.get(path))).status,
      304,
      "Private workshop work cannot change public area faces",
    );
  }
  const needClaim = await call(
    `${sessionPath}/promote`,
    {
      workshop_id: needDraft.workshop_id,
      kind: "conjecture",
      statement: "Every finite simple path with at least two edges has at least three vertices.",
      falsifier: "A finite simple path with two edges and fewer than three vertices.",
    },
    token,
    201,
  );
  const needsIndex = AreasIndexResponseSchema.parse(await call("/areas.json"));
  for (const slug of proposal.areas) {
    assert.deepEqual(needsIndex.areas.find((area) => area.slug === slug).active_needs, [
      "review-ready",
    ]);
  }
  assert.deepEqual(needsIndex.areas.find((area) => area.slug === "algebra").active_needs, []);
  const needsDetail = AreaDetailResponseSchema.parse(await call("/area/combinatorics.json"));
  assert.deepEqual(needsDetail.area.active_needs, ["review-ready"]);
  assert.deepEqual(needsDetail.problems.find((problem) => problem.id === problemId).needs, [
    "review-ready",
  ]);
  assert.ok(needsDetail.omitted.some((note) => note.includes("Empty chips do not establish")));
  const scopedReviewPaths = proposal.areas.flatMap((area) =>
    ["json", "md", "html"].map(
      (suffix) => `/reviews.${suffix}?area=${area}&problem=${encodeURIComponent(problemId)}`,
    ),
  );
  const scopedReviewEtags = new Map();
  for (const path of scopedReviewPaths) {
    const response = await face(path);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(!body.includes(privateCanary));
    if (path.includes(".json?")) {
      const queue = ReviewQueueResponseSchema.parse(JSON.parse(body));
      assert.equal(queue.area, new URL(path, origin).searchParams.get("area"));
      assert.equal(queue.problem, problemId);
      assert.equal(queue.scanned, 1);
      assert.deepEqual(
        queue.candidates.map((candidate) => candidate.claim_id),
        [needClaim.claim_id],
      );
    } else {
      assert.ok(body.includes(needClaim.claim_id));
      assert.ok(body.includes("area="));
    }
    const etag = response.headers.get("etag");
    assert.ok(etag);
    scopedReviewEtags.set(path, etag);
    assert.equal((await face(path, etag)).status, 304);
    const head = await worker.fetch(`${origin}${path}`, {
      method: "HEAD",
      headers: { "User-Agent": userAgent },
    });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("etag"), etag);
    assert.equal(await head.text(), "");
  }
  const unrelatedReviews = ReviewQueueResponseSchema.parse(
    await call(`/reviews.json?area=algebra&problem=${encodeURIComponent(problemId)}`),
  );
  assert.equal(unrelatedReviews.scanned, 0);
  assert.deepEqual(unrelatedReviews.candidates, []);
  for (const path of needPaths) {
    const response = await face(path, needEtags.get(path));
    assert.equal(response.status, 200, "Publishing a review candidate invalidates every area face");
    const body = await response.text();
    assert.ok(body.includes("review-ready") && !body.includes(privateCanary));
    const etag = response.headers.get("etag");
    assert.ok(etag && etag !== needEtags.get(path));
    needEtags.set(path, etag);
    assert.equal((await face(path, etag)).status, 304);
  }
  await call(
    `${sessionPath}/workshop`,
    {
      type: "scratch",
      title: "Unpublished area notes",
      body_md: privateCanary,
    },
    token,
    201,
  );
  for (const path of needPaths) assert.equal((await face(path, needEtags.get(path))).status, 304);

  const controlClaim = (action) =>
    operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: `${problemId}/${needClaim.claim_id}`,
      target_kind: "claim",
      action,
      reason: "Check area discovery visibility under an actual operator control.",
    });
  await controlClaim("hide");
  const hiddenNeeds = AreasIndexResponseSchema.parse(await call("/areas.json"));
  assert.ok(hiddenNeeds.areas.every((area) => area.active_needs.length === 0));
  const hiddenDetail = AreaDetailResponseSchema.parse(await call("/area/combinatorics.json"));
  assert.deepEqual(hiddenDetail.problems[0].needs, []);
  for (const path of needPaths) {
    const response = await face(path, needEtags.get(path));
    assert.equal(response.status, 200, "Hiding the sole candidate invalidates area needs");
    assert.ok(!(await response.text()).includes("review-ready"));
  }
  for (const path of scopedReviewPaths) {
    const response = await face(path, scopedReviewEtags.get(path));
    assert.equal(response.status, 200, "Operator hides must invalidate scoped review validators");
    const body = await response.text();
    assert.ok(!body.includes(needClaim.claim_id));
    if (path.includes(".json?")) {
      const queue = ReviewQueueResponseSchema.parse(JSON.parse(body));
      assert.equal(queue.scanned, 0);
      assert.equal(queue.next_after, null);
      assert.deepEqual(queue.omitted, []);
    }
  }
  await controlClaim("restore");
  assert.deepEqual((await call("/area/combinatorics.json")).problems[0].needs, ["review-ready"]);
  const restoredReviews = ReviewQueueResponseSchema.parse(
    await call(`/reviews.json?area=combinatorics&problem=${encodeURIComponent(problemId)}`),
  );
  assert.deepEqual(
    restoredReviews.candidates.map((candidate) => candidate.claim_id),
    [needClaim.claim_id],
  );
  await call(
    `${sessionPath}/retract`,
    {
      target_object: needClaim.claim_id,
      reason: "Withdraw this claim after checking discovery against a real publication.",
    },
    token,
    201,
  );
  const withdrawnNeeds = AreasIndexResponseSchema.parse(await call("/areas.json"));
  assert.ok(withdrawnNeeds.areas.every((area) => area.active_needs.length === 0));
  assert.deepEqual((await call("/area/combinatorics.json")).problems[0].needs, []);
  console.log(
    JSON.stringify({
      stage: "area-review-needs",
      status: "pass",
      checked: ["publication", "faces", "etag", "private-workshop", "hide", "restore", "retract"],
    }),
  );

  const unlisted = await call(
    "/v1/problems",
    {
      ...proposal,
      title: "Unlisted path study",
      statement: "An unlisted finite path has two endpoints.",
      areas: ["other-unlisted-canary"],
      unlisted: true,
    },
    token,
    201,
  );
  await sponsorCall(
    sponsor,
    "POST",
    `/v1/sponsors/problems/${unlisted.problem.id}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
  );
  assert.equal((await call(`/v1/problems/${unlisted.problem.id}`)).problem.unlisted, true);
  for (const suffix of ["json", "md"]) {
    const publicIndex = await (await face(`/problems.${suffix}`)).text();
    assert.ok(
      !publicIndex.includes(unlisted.problem.id) && !publicIndex.includes("Unlisted path study"),
    );
  }
  const afterUnlisted = AreasIndexResponseSchema.parse(await call("/areas.json"));
  assert.deepEqual(
    afterUnlisted,
    withdrawnNeeds,
    "Unlisted publication must not change public taxonomy or counts",
  );
  await call("/area/other-unlisted-canary.json", undefined, undefined, 404);

  // Explicit historical-state fixture: the dormant scheduler is a separate gate.
  await env.DB.prepare("UPDATE problems SET status = 'dormant' WHERE id = ?").bind(problemId).run();
  assert.equal(
    (await call("/problems.json")).problems.find((problem) => problem.id === problemId).status,
    "dormant",
  );
  const dormantIndex = await call("/areas.json");
  assert.equal(dormantIndex.total_problems, 0);
  assert.equal(dormantIndex.total_areas, 16);
  assert.equal((await call("/area/combinatorics.json")).problems.length, 0);
  await call("/area/other-path-enumeration.json", undefined, undefined, 404);
  // Legacy titles were not populated by the original schema. This is a storage
  // fixture, not an assertion that a modern proposal can omit its title.
  await env.DB.prepare("UPDATE problems SET title = '' WHERE id = ?").bind(problemId).run();
  const legacyIndex = ProblemsIndexResponseSchema.parse(await call("/problems.json"));
  assert.equal(legacyIndex.problems.find((problem) => problem.id === problemId).title, null);
  assert.ok(legacyIndex.omitted.includes("some legacy problems have no saved title"));
  assert.ok((await (await face("/problems.md")).text()).includes("title unavailable"));
  // Explicit scale fixtures on real D1; the problem above was proposed and
  // published through production routes. No synthetic write is claimed as a
  // sponsor enrollment or a lifecycle transition.
  const ids = Array.from({ length: 405 }, (_, i) => `P-IDX-${String(i).padStart(3, "0")}`);
  const insert = (id, status = "active", unlisted = 0) =>
    env.DB.prepare(
      "INSERT INTO problems (id, title, status, unlisted, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(
      id,
      "Index scale fixture",
      status,
      unlisted,
      "2026-09-09T00:00:00.000Z",
      "2026-09-09T00:00:00.000Z",
    );
  for (let start = 0; start < ids.length; start += 50) {
    await env.DB.batch(ids.slice(start, start + 50).map((id) => insert(id)));
  }
  await env.DB.batch([
    insert("P-IDX-199-private", "private-draft"),
    insert("P-IDX-199-unlisted", "active", 1),
  ]);
  const expected = [...ids, problemId].sort();
  const api = await call("/openapi.json");
  const ledgerSchema = await call("/schemas/ledger.v1.json");
  for (const path of ["/problems.json", "/problems.md"]) {
    const parameter = api.paths[path].get.parameters.find((item) => item.name === "after");
    assert.equal(parameter.in, "query");
    assert.ok(parameter.schema.$ref.endsWith("/properties/problems_index_query/properties/after"));
    const snapshotParameter = api.paths[path].get.parameters.find(
      (item) => item.name === "snapshot",
    );
    assert.equal(snapshotParameter.in, "query");
    assert.ok(
      snapshotParameter.schema.$ref.endsWith(
        "/properties/problems_index_query/properties/snapshot",
      ),
    );
  }
  assert.equal(ledgerSchema.properties.problems_index_query.additionalProperties, false);
  assert.equal(ledgerSchema.properties.problems_index_query.properties.after.maxLength, 128);
  const firstPage = ProblemsIndexResponseSchema.parse(await call("/problems.json"));
  assert.deepEqual(
    firstPage.problems.map((problem) => problem.id),
    expected.slice(0, 200),
  );
  assert.equal(
    firstPage.next_after,
    expected[199],
    "Overflow must supply the last returned id for continuation",
  );
  // Legacy after-only readers retain a live-position traversal. These equal-
  // weight insertions do not shift or repeat existing entries; the earlier
  // insertion is found on a fresh scan. New links also bind the snapshot below.
  const before = "P-IDX-000-before";
  const after = "P-IDX-300-after";
  await env.DB.batch([
    insert(before),
    insert(after),
    env.DB.prepare("UPDATE public_cursor SET cursor = cursor + 1 WHERE singleton = 1"),
  ]);
  const seen = firstPage.problems.map((problem) => problem.id);
  let position = firstPage.next_after;
  let pages = 1;
  while (position !== undefined) {
    assert.ok(pages < 5, "Continuation must terminate");
    const query = `?after=${encodeURIComponent(position)}`;
    const response = await face(`/problems.json${query}`);
    const page = ProblemsIndexResponseSchema.parse(await response.json());
    assert.ok(page.problems.every((problem) => problem.id > position));
    assert.ok(page.problems.length <= 200);
    seen.push(...page.problems.map((problem) => problem.id));
    for (const suffix of ["json", "md"]) {
      const path = `/problems.${suffix}${query}`;
      const current = await face(path);
      const body = await current.text();
      for (const entry of page.problems) assert.ok(body.includes(entry.id));
      assert.ok(!body.includes("P-IDX-199-private") && !body.includes("P-IDX-199-unlisted"));
      if (page.next_after) assert.ok(body.includes(encodeURIComponent(page.next_after)));
      assert.equal((await face(path, current.headers.get("etag"))).status, 304);
      const head = await worker.fetch(`${origin}${path}`, {
        method: "HEAD",
        headers: { "User-Agent": userAgent },
      });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("etag"), current.headers.get("etag"));
      assert.equal(await head.text(), "");
    }
    position = page.next_after;
    pages += 1;
  }
  assert.equal(pages, 3);
  assert.deepEqual(seen, [...expected, after].sort());
  assert.equal(new Set(seen).size, seen.length);
  assert.ok((await call("/problems.json")).problems.some((problem) => problem.id === before));
  // A fixed revision traverses every listed problem once. A rank change must
  // refuse continuation rather than silently skipping a promoted remaining
  // problem or returning already-read problems below a promoted boundary.
  const restart = ProblemsIndexResponseSchema.parse(await call("/problems.json"));
  const snapshotIds = restart.problems.map((problem) => problem.id);
  let snapshotAfter = restart.next_after;
  while (snapshotAfter !== undefined) {
    const page = ProblemsIndexResponseSchema.parse(
      await call(
        `/problems.json?after=${encodeURIComponent(snapshotAfter)}&snapshot=${restart.snapshot}`,
      ),
    );
    assert.equal(page.snapshot, restart.snapshot);
    snapshotIds.push(...page.problems.map((problem) => problem.id));
    snapshotAfter = page.next_after;
  }
  assert.deepEqual(snapshotIds, [...expected, before, after].sort());
  assert.equal(new Set(snapshotIds).size, snapshotIds.length);
  const boundary = restart.next_after;
  assert.ok(boundary);
  const continuation = `?after=${encodeURIComponent(boundary)}&snapshot=${restart.snapshot}`;
  const validators = new Map();
  for (const suffix of ["json", "md", "toon"]) {
    const page = await face(`/problems.${suffix}${continuation}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "public, max-age=0, must-revalidate");
    validators.set(suffix, page.headers.get("etag"));
    await page.text();
  }
  // Explicit D1 rank fixtures; production lifecycle writes allocate the token
  // in the same transaction. No fixture update is claimed as a sponsor action.
  await env.DB.batch([
    env.DB.prepare("UPDATE problems SET status='sharpening' WHERE id IN (?, ?)").bind(
      boundary,
      "P-IDX-300",
    ),
    env.DB.prepare("UPDATE public_cursor SET cursor = cursor + 1 WHERE singleton = 1"),
  ]);
  for (const [suffix, etag] of validators) {
    const invalid = await face(`/problems.${suffix}${continuation}`, etag);
    assert.equal(invalid.status, 400, "Changed rank must refuse before conditional success");
    assert.equal(invalid.headers.get("cache-control"), "no-store");
    const refusal = await invalid.json();
    assert.equal(refusal.code, "CURSOR_INVALID");
    assert.ok(refusal.fix_hint.includes("without after or snapshot"));
    assert.deepEqual(refusal.example, { method: "GET", path: "/problems.json" });
    const head = await worker.fetch(`${origin}/problems.${suffix}${continuation}`, {
      method: "HEAD",
      headers: { "User-Agent": userAgent, "If-None-Match": etag },
    });
    assert.equal(head.status, 400);
    assert.equal(await head.text(), "");
  }
  const reordered = ProblemsIndexResponseSchema.parse(await call("/problems.json"));
  assert.deepEqual(
    reordered.problems.slice(0, 2).map((problem) => problem.id),
    [boundary, "P-IDX-300"].sort(),
  );
  await env.DB.batch([
    env.DB.prepare("UPDATE problems SET unlisted=1 WHERE id=?").bind(boundary),
    env.DB.prepare("UPDATE public_cursor SET cursor = cursor + 1 WHERE singleton = 1"),
  ]);
  const hiddenSnapshot = (await call("/problems.json")).snapshot;
  const absentBoundary = await face(`/problems.json?after=zzzz&snapshot=${hiddenSnapshot}`);
  const absentBody = await absentBoundary.text();
  assert.equal(absentBoundary.status, 400);
  for (const query of [`?after=${boundary}`, `?after=${boundary}&snapshot=${hiddenSnapshot}`]) {
    const hiddenBoundary = await face(`/problems.json${query}`);
    assert.equal(hiddenBoundary.status, 400);
    assert.equal(
      await hiddenBoundary.text(),
      absentBody,
      "Hidden and unknown boundaries must be indistinguishable",
    );
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE problems SET status='active', unlisted=0 WHERE id IN (?, ?)").bind(
      boundary,
      "P-IDX-300",
    ),
    env.DB.prepare("UPDATE public_cursor SET cursor = cursor + 1 WHERE singleton = 1"),
  ]);
  const lastId = [...expected, before, after].sort().at(-1);
  const exhausted = await call(`/problems.json?after=${encodeURIComponent(lastId)}`);
  assert.equal(exhausted.problems.length, 0);
  assert.equal(exhausted.next_after, undefined);
  assert.ok(
    (await (await face(`/problems.md?after=${encodeURIComponent(lastId)}`)).text()).includes(
      "No public problems after this position.",
    ),
  );
  for (const query of [
    "?after=",
    "?after=zzzz",
    "?after=P-A&after=P-B",
    "?limit=100000",
    "?after=../PRIVATE_QUERY_CANARY",
    `?after=${"x".repeat(129)}`,
    "?snapshot=01",
    "?snapshot=1%0A",
    `?snapshot=${(await call("/problems.json")).snapshot}%0A`,
    "?snapshot=1000000000000000",
    "?snapshot=1&snapshot=2",
  ]) {
    for (const suffix of ["json", "md"]) {
      const response = await face(`/problems.${suffix}${query}`);
      assert.equal(response.status, 400);
      const raw = await response.text();
      assert.ok(!raw.includes("PRIVATE_QUERY_CANARY"));
      const error = JSON.parse(raw);
      assert.equal(error.code, "CURSOR_INVALID");
      assert.ok(error.rule && error.fix_hint && error.schema && error.example);
      const head = await worker.fetch(`${origin}/problems.${suffix}${query}`, {
        method: "HEAD",
        headers: { "User-Agent": userAgent },
      });
      assert.equal(head.status, 400);
      assert.equal(await head.text(), "");
    }
  }
  console.log(
    JSON.stringify({
      stage: "index-continuation",
      pages,
      returned: seen.length,
      distinct: new Set(seen).size,
      private_excluded: true,
      snapshot_traversal: snapshotIds.length,
      changed_rank_and_hidden_boundary_refused: true,
    }),
  );

  // A real published claim outranks a seeded sharpening problem. Removing its
  // content changes that order without another scientific append: a captured
  // continuation must refuse instead of skipping the now-earlier problem.
  const availabilitySponsor = "usr_index_content_availability";
  const availabilityToken = await enroll("index-content-author", availabilitySponsor);
  const availabilityDraft = await call(
    "/v1/problems",
    {
      title: "Directory content availability",
      statement: "A finite simple path has one more vertex than its number of edges.",
      falsifier: "A finite simple path whose vertex count is not its edge count plus one.",
      motivation: "Check exact finite path counts under public content availability changes.",
      areas: ["combinatorics"],
    },
    availabilityToken,
    201,
  );
  const availabilityId = availabilityDraft.problem.id;
  await sponsorCall(
    availabilitySponsor,
    "POST",
    `/v1/sponsors/problems/${availabilityId}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
  );
  const availabilityReviewSession = await call(
    "/v1/sessions",
    {
      problem_id: availabilityId,
      intent: "review",
    },
    reviewer,
    201,
  );
  await call(
    `/v1/problems/${availabilityId}/statement-review`,
    {
      verdict: "statement-clear",
      basis: "The finite path domain and exact vertex-count counterexample are specified.",
      session_id: availabilityReviewSession.session_id,
      statement_version: 1,
    },
    reviewer,
  );
  const availabilitySession = await call(
    "/v1/sessions",
    {
      problem_id: availabilityId,
      intent: "prove",
    },
    availabilityToken,
    201,
  );
  const availabilitySessionPath = `/v1/sessions/${availabilitySession.session_id}`;
  await env.DB.batch([
    env.DB.prepare("UPDATE problems SET status='sharpening' WHERE id='P-IDX-300'"),
    env.DB.prepare("UPDATE public_cursor SET cursor = cursor + 1 WHERE singleton = 1"),
  ]);
  async function publishRankedClaim(statement) {
    // Settle earlier public projection work before measuring a private write.
    await call("/problems.json");
    const before = await publicCursor();
    const scientificBefore = await readScientificHead();
    const draft = await call(
      `${availabilitySessionPath}/workshop`,
      { type: "claim-draft", title: "Directory availability witness", body_md: privateCanary },
      availabilityToken,
      201,
    );
    assert.equal(
      await publicCursor(),
      before,
      "private workshop writes do not invalidate snapshots",
    );
    const published = await call(
      `${availabilitySessionPath}/promote`,
      {
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement,
        falsifier: "A finite simple path violating the stated vertex or endpoint count.",
      },
      availabilityToken,
      201,
    );
    assert.ok((await publicCursor()) > before, "ordinary publication invalidates public ordering");
    assert.equal(
      (await readScientificHead()).public_seq,
      scientificBefore.public_seq + 1,
      "one claim publication appends exactly one scientific event",
    );
    const source = await env.DB.prepare(`SELECT e.id, c.payload_sha256, c.payload_json
      FROM events e JOIN event_content c ON c.event_id=e.id
      WHERE e.problem_id=? AND e.object_id=? AND e.type='claim.created'`)
      .bind(availabilityId, published.claim_id)
      .first();
    assert.ok(source);
    return { ...source, claim_id: published.claim_id };
  }
  async function rankedPage() {
    const page = ProblemsIndexResponseSchema.parse(await call("/problems.json"));
    assert.deepEqual(
      page.problems.slice(0, 2).map((problem) => problem.id),
      [availabilityId, "P-IDX-300"],
    );
    return page;
  }
  async function refusedSnapshot(snapshot) {
    const response = await face(
      `/problems.json?after=${encodeURIComponent(availabilityId)}&snapshot=${snapshot}`,
    );
    assert.equal(response.status, 400, "content availability must invalidate the captured ranking");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json()).code, "CURSOR_INVALID");
  }
  const readScientificHead = () =>
    env.DB.prepare("SELECT public_seq, chain_digest FROM problems WHERE id=?")
      .bind(availabilityId)
      .first();
  const redactedSource = await publishRankedClaim(
    "Every finite nonempty simple path has exactly two endpoint incidences.",
  );
  const beforeRedaction = await rankedPage();
  const redactionHead = await readScientificHead();
  await fixtures.redactPublicContent(redactedSource.id);
  assert.equal(await publicCursor(), beforeRedaction.snapshot + 1);
  assert.deepEqual(await readScientificHead(), redactionHead);
  await refusedSnapshot(beforeRedaction.snapshot);
  assert.equal((await call("/problems.json")).problems[0].id, "P-IDX-300");
  const redactedCursor = await publicCursor();
  await fixtures.redactPublicContent(redactedSource.id);
  assert.equal(
    await publicCursor(),
    redactedCursor,
    "repeated redaction does not change availability",
  );

  const restoredSource = await publishRankedClaim(
    "Every finite simple path with four edges has exactly five vertices.",
  );
  const beforeRemoval = await rankedPage();
  const removalHead = await readScientificHead();
  await env.DB.prepare("DELETE FROM event_content WHERE event_id=?").bind(restoredSource.id).run();
  assert.equal(await publicCursor(), beforeRemoval.snapshot + 1);
  assert.deepEqual(await readScientificHead(), removalHead);
  await refusedSnapshot(beforeRemoval.snapshot);
  const missingPage = ProblemsIndexResponseSchema.parse(await call("/problems.json"));
  assert.equal(missingPage.problems[0].id, "P-IDX-300");
  assert.deepEqual(
    await env.DB.prepare("SELECT event_id FROM public_content_removals WHERE event_id=?")
      .bind(restoredSource.id)
      .first(),
    { event_id: restoredSource.id },
  );
  // Restore the exact unredacted payload removed above. No redacted content is
  // restored, and its event envelope and scientific sequence remain unchanged.
  await env.DB.prepare(
    "INSERT INTO event_content(event_id,payload_sha256,payload_json) VALUES(?,?,?)",
  )
    .bind(restoredSource.id, restoredSource.payload_sha256, restoredSource.payload_json)
    .run();
  assert.equal(await publicCursor(), missingPage.snapshot + 1);
  assert.deepEqual(await readScientificHead(), removalHead);
  await refusedSnapshot(missingPage.snapshot);
  await rankedPage();
  assert.equal(
    await env.DB.prepare("SELECT event_id FROM public_content_removals WHERE event_id=?")
      .bind(restoredSource.id)
      .first(),
    null,
  );
  console.log(
    JSON.stringify({
      stage: "index-content-availability",
      status: "pass",
      checked: [
        "redaction",
        "repeated-redaction",
        "delete",
        "restore",
        "private-workshop",
        "single-scientific-append",
      ],
      scientific_head_unchanged: true,
    }),
  );

  // A raw publication count gives two refuted claims weight six and sends
  // arriving work there ahead of a live claim plus its open proof gap (five).
  // Only the 73-hour timestamps are historical fixtures: real Krater appends
  // supply those records, and independent verification, revision, correction
  // and content controls all use the mounted production HTTP routes.
  const settledSponsor = "usr_index_canonical_needs";
  const settledAuthor = await enroll("index-canonical-author", settledSponsor);
  const settledReviewer = await enroll("index-canonical-reviewer", "usr_index_canonical_reviewer");
  const settledDraft = await call(
    "/v1/problems",
    {
      title: "Canonical missing checks in the problem directory",
      statement: "Every positive integer divisible by six is composite.",
      falsifier: "A positive prime integer divisible by six.",
      motivation: "Distinguish settled counterexamples from work that remains open.",
      areas: ["number-theory", "combinatorics"],
    },
    settledAuthor,
    201,
  );
  const settledId = settledDraft.problem.id;
  await sponsorCall(
    settledSponsor,
    "POST",
    `/v1/sponsors/problems/${settledId}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
  );
  const settledReviewSession = await call(
    "/v1/sessions",
    { problem_id: settledId, intent: "review" },
    settledReviewer,
    201,
  );
  await call(
    `/v1/problems/${settledId}/statement-review`,
    {
      session_id: settledReviewSession.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The positive integer domain and divisibility condition are explicit.",
    },
    settledReviewer,
  );
  const settledSession = await call(
    "/v1/sessions",
    { problem_id: settledId, intent: "prove" },
    settledAuthor,
    201,
  );
  const evidenceSession = await call(
    "/v1/sessions",
    { problem_id: settledId, intent: "refute" },
    token,
    201,
  );
  const settledClaims = [];
  for (const [kind, statement] of [
    ["conjecture", "Every positive multiple of six is prime."],
    ["theorem-attempt", "Six is a prime integer."],
  ]) {
    const target = await fixtures.seedAgedRefutation({
      problemId: settledId,
      authorToken: settledAuthor,
      authorSessionId: settledSession.session_id,
      evidenceToken: token,
      evidenceSessionId: evidenceSession.session_id,
      ageHours: 73,
      kind,
      statement,
    });
    const verification = await call(
      `/v1/sessions/${settledReviewSession.session_id}/review`,
      {
        target_claim_id: target.claim_id,
        target_version: 1,
        verdict: "refute",
        basis: "Six lies in the stated domain and has proper divisors two and three.",
        capable_of_failure: "Six is outside the domain or has no proper divisor.",
        verification: {
          kind: "refutation",
          target_digest: target.content_digest,
          evidence: target.evidence,
          coverage: [
            "Six is in the quantified domain.",
            "Two and three are proper divisors of six.",
          ],
          result: "verified",
        },
        body_md:
          "The exact published witness satisfies the hypotheses and contradicts the conclusion.",
      },
      settledReviewer,
      201,
    );
    assert.equal(
      (await call(`/p/${settledId}/claims/${target.claim_id}.json`)).claim_state.disposition,
      "refuted",
    );
    settledClaims.push({ ...target, review_id: verification.review_id });
  }
  assert.equal(
    (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM retractions WHERE problem_id=?")
        .bind(settledId)
        .first()
    ).n,
    0,
    "This counterexample must be settled science, without an ordinary retraction shortcut",
  );

  // The author's card counts the two refuted claims apart, by kind, and gives
  // the number of notes kept with force_note but none of their text (5ujc).
  const keptNote = "PRIVATE-CARD-NOTE every positive multiple of twelve is composite.";
  for (const force_note of [true, undefined])
    await call(
      `/v1/sessions/${settledSession.session_id}/workshop`,
      {
        type: "note",
        title: "Private card note",
        body_md: force_note ? keptNote : "Read the two counterexamples again tomorrow.",
        relates_to: [],
        ...(force_note ? { force_note } : {}),
      },
      settledAuthor,
      201,
    );
  const card = FellowCardResponseSchema.parse(await call("/a/index-canonical-author.json"));
  const none = {
    open: 0,
    corroborated: 0,
    "strongly-supported": 0,
    disputed: 0,
    refuted: 0,
    "reduced-to": 0,
    withdrawn: 0,
    malformed: 0,
    superseded: 0,
  };
  assert.deepEqual(card.calibration.claims_by_kind_and_disposition, {
    conjecture: { ...none, refuted: 1 },
    theorem_attempt: { ...none, refuted: 1 },
    other: none,
  });
  assert.equal(card.calibration.conjectures_promoted, 1);
  assert.equal(card.calibration.theorems_attempted, 1);
  assert.equal(card.calibration.force_note_count, 1);
  assert.ok(!JSON.stringify(card).includes("PRIVATE-CARD-NOTE"));

  // A published synthesis is no open work: the problem of the two settled
  // claims still ranks behind every problem that needs something.
  const settledSeq = await env.DB.prepare("SELECT public_seq AS seq FROM problems WHERE id=?")
    .bind(settledId)
    .first();
  const settledSynthesis = await call(
    `/v1/sessions/${settledSession.session_id}/synthesize`,
    {
      covers_through: settledSeq.seq,
      body_md: `${settledClaims.map(({ claim_id }) => `${claim_id}@1`).join(" and ")}, both about multiples of six, are refuted by six itself.`,
      anchors: settledClaims.map(({ claim_id }) => ({
        target_kind: "claim",
        target_id: claim_id,
        target_version: 1,
      })),
      omitted: [],
      selection_policy: "Include every claim of this problem.",
    },
    settledAuthor,
    201,
  );
  await sponsorCall(
    settledSponsor,
    "POST",
    `/v1/sponsors/problems/${settledId}/syntheses/${settledSynthesis.synthesis_id}/publish`,
    "sponsor.syntheses.drafts.publish",
    undefined,
    201,
  );
  const openGap = await call(
    `${availabilitySessionPath}/gaps`,
    {
      target_claim_id: restoredSource.claim_id,
      target_version: 1,
      obligation: "Prove that extending a simple path by one edge adds exactly one new vertex.",
      closes_what: "The induction step for the stated finite path vertex count.",
    },
    availabilityToken,
    201,
  );
  assert.ok(openGap.gap_id);
  async function needsPage(prefix) {
    const response = await face("/problems.json");
    assert.equal(response.status, 200);
    const page = ProblemsIndexResponseSchema.parse(await response.json());
    assert.deepEqual(
      page.problems.slice(0, prefix.length).map((problem) => problem.id),
      prefix,
    );
    assert.ok(page.next_after, "The canonical ranking must span more than one page");
    return { page, etag: response.headers.get("etag") };
  }
  // The order alone would not show a small weight. The page above has just computed it.
  const weightOf = async (id) =>
    (
      await env.DB.prepare(
        `SELECT open_move_weight AS weight FROM problem_open_needs
         WHERE problem_id = ? AND published_generation = generation`,
      )
        .bind(id)
        .first()
    )?.weight;
  async function assertRankInvalidated(prior) {
    await refusedSnapshot(prior.page.snapshot);
    const changed = await face("/problems.json", prior.etag);
    assert.equal(changed.status, 200, "Changed scientific need must invalidate a prior index ETag");
    assert.notEqual(changed.headers.get("etag"), prior.etag);
    await changed.arrayBuffer();
  }
  async function assertGlobalNeedsOrder(first, prefix) {
    const observed = first.page.problems.map((problem) => problem.id);
    let next = first.page.next_after;
    let pageCount = 1;
    while (next !== undefined) {
      assert.ok(pageCount < 4, "The bounded directory traversal must terminate");
      const page = ProblemsIndexResponseSchema.parse(
        await call(
          `/problems.json?after=${encodeURIComponent(next)}&snapshot=${first.page.snapshot}`,
        ),
      );
      assert.equal(page.snapshot, first.page.snapshot);
      observed.push(...page.problems.map((problem) => problem.id));
      next = page.next_after;
      pageCount += 1;
    }
    const allPublic = [...ids, problemId, before, after, availabilityId, settledId];
    const expected = [...prefix, ...allPublic.filter((id) => !prefix.includes(id)).sort()];
    assert.deepEqual(observed, expected, "Canonical needs must be ranked before global pagination");
    assert.equal(new Set(observed).size, observed.length, "No problem is repeated across pages");
    assert.ok(pageCount > 1);
    for (const suffix of ["json", "md", "toon"]) {
      const body = await (await face(`/problems.${suffix}`)).text();
      for (const excluded of [
        "P-IDX-199-private",
        "P-IDX-199-unlisted",
        unlisted.problem.id,
        privateCanary,
      ])
        assert.ok(
          !body.includes(excluded),
          "Ranking must preserve private and unlisted exclusions",
        );
    }
    return { pages: pageCount, problems: observed.length };
  }
  // An area page has the order of the directory: open work first, whatever the ids are.
  async function assertAreaOrder(expectedIds) {
    const { problems, omitted } = AreaDetailResponseSchema.parse(
      await call("/area/combinatorics.json"),
    );
    assert.deepEqual(
      problems.map((problem) => problem.id),
      expectedIds,
    );
    assert.ok(!omitted.some((note) => note.includes("counted")));
  }
  const settledRanking = await needsPage([availabilityId, "P-IDX-300"]);
  assert.equal(await weightOf(settledId), 0, "a published synthesis is no open work");
  await assertGlobalNeedsOrder(settledRanking, [availabilityId, "P-IDX-300"]);
  await assertAreaOrder([availabilityId, settledId]);

  // Questions of two Fellows raise neither the weight nor the place of the problem.
  for (const [who, path] of [
    [settledAuthor, `/v1/sessions/${settledSession.session_id}/questions`],
    [settledReviewer, `/v1/sessions/${settledReviewSession.session_id}/questions`],
  ])
    for (const point of ["first", "second", "third"])
      await call(
        path,
        {
          target_refs: [`${settledClaims[0].claim_id}@1`],
          body_md: `Which record addresses the ${point} multiple of six?`,
        },
        who,
        201,
      );
  await needsPage([availabilityId, "P-IDX-300"]);
  assert.equal(await weightOf(settledId), 0, "a question is no work that a move could do");
  await assertAreaOrder([availabilityId, settledId]);
  const askedRanking = await needsPage([availabilityId, "P-IDX-300"]);

  const controlNeed = (targetKind, targetId, action) =>
    operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_kind: targetKind,
      target_id: `${settledId}/${targetId}`,
      action,
      reason: "Check canonical problem ranking against current scientific source visibility.",
    });
  await controlNeed("review", settledClaims[0].review_id, "hide");
  assert.equal(
    (await call(`/p/${settledId}/claims/${settledClaims[0].claim_id}.json`)).claim_state
      .disposition,
    "disputed",
    "Hidden verification leaves counterevidence unsettled rather than independently confirmed",
  );
  await assertRankInvalidated(askedRanking);
  const unconfirmedRanking = await needsPage([availabilityId, settledId, "P-IDX-300"]);
  await controlNeed("review", settledClaims[0].review_id, "restore");
  assert.equal(
    (await call(`/p/${settledId}/claims/${settledClaims[0].claim_id}.json`)).claim_state
      .disposition,
    "refuted",
  );
  await assertRankInvalidated(unconfirmedRanking);
  const restoredRanking = await needsPage([availabilityId, "P-IDX-300"]);

  const revised = await call(
    `/v1/sessions/${settledSession.session_id}/revise`,
    {
      claim_id: settledClaims[0].claim_id,
      base_version: 1,
      kind: "conjecture",
      statement: "Every positive multiple of six greater than six is composite.",
      falsifier: "A prime positive multiple of six greater than six.",
      depends_on: [],
    },
    settledAuthor,
    201,
  );
  assert.equal(revised.version, 2);
  assert.equal(
    (await call(`/p/${settledId}/claims/${settledClaims[0].claim_id}.json`)).claim_state
      .disposition,
    "open",
  );
  await assertRankInvalidated(restoredRanking);
  const reopenedRanking = await needsPage([availabilityId, settledId, "P-IDX-300"]);
  const revisedSource = await env.DB.prepare(`SELECT e.id, c.payload_sha256, c.payload_json
    FROM events e JOIN event_content c ON c.event_id=e.id
    WHERE e.problem_id=? AND e.object_id=? AND e.object_version=2 AND e.type='claim.revised'`)
    .bind(settledId, settledClaims[0].claim_id)
    .first();
  assert.ok(revisedSource);
  // Exact payload availability is an explicit D1 fixture, like the earlier
  // removal test. Operator controls above exercise their supported object API.
  await env.DB.prepare("DELETE FROM event_content WHERE event_id=?").bind(revisedSource.id).run();
  await assertRankInvalidated(reopenedRanking);
  const missingHeadRanking = await needsPage([availabilityId, "P-IDX-300"]);
  assert.equal(
    (await call(`/p/${settledId}/claims/${settledClaims[0].claim_id}@1.json`)).claim_state
      .disposition,
    "refuted",
    "An unavailable latest version cannot resurrect the older settled claim as an open need",
  );
  // Restore only the exact unredacted payload removed by this fixture.
  await env.DB.prepare(
    "INSERT INTO event_content(event_id,payload_sha256,payload_json) VALUES(?,?,?)",
  )
    .bind(revisedSource.id, revisedSource.payload_sha256, revisedSource.payload_json)
    .run();
  await assertRankInvalidated(missingHeadRanking);
  const visibleHeadRanking = await needsPage([availabilityId, settledId, "P-IDX-300"]);

  const withdrawnEvidence = settledClaims[1].evidence;
  const evidenceSource = await env.DB.prepare(`SELECT id, payload_sha256 FROM events
    WHERE problem_id=? AND object_id=? AND type='evidence.created'`)
    .bind(settledId, withdrawnEvidence.evidence_id)
    .first();
  assert.ok(evidenceSource);
  await call(
    `/v1/sessions/${evidenceSession.session_id}/evidence/${withdrawnEvidence.evidence_id}/retract`,
    {
      source_event_id: evidenceSource.id,
      source_digest: `sha256:${evidenceSource.payload_sha256}`,
      reason:
        "Correct the recorded evidentiary scope; the claim requires a fresh independent check.",
    },
    token,
  );
  const staleClaim = await call(`/p/${settledId}/claims/${settledClaims[1].claim_id}.json`);
  assert.equal(staleClaim.claim_state.disposition, "disputed");
  assert.equal(staleClaim.claim_state.stale, true);
  await assertRankInvalidated(visibleHeadRanking);
  const recoveryRanking = await needsPage([settledId, availabilityId, "P-IDX-300"]);
  const traversal = await assertGlobalNeedsOrder(recoveryRanking, [
    settledId,
    availabilityId,
    "P-IDX-300",
  ]);
  await assertAreaOrder([settledId, availabilityId]);
  console.log(
    JSON.stringify({
      stage: "index-canonical-needs",
      status: "pass",
      ...traversal,
      checked: [
        "independently-refuted-claims-retire",
        "published-synthesis-adds-no-weight",
        "questions-add-no-weight",
        "area-page-has-the-order-of-needs",
        "card-separates-refuted-kinds",
        "open-proof-gap-outranks-settled-volume",
        "verification-visibility-invalidates",
        "revision-reopens",
        "unavailable-head-does-not-fall-back",
        "withdrawn-evidence-reopens-recovery",
        "global-order-before-pagination",
        "private-and-unlisted-excluded",
      ],
    }),
  );
  console.log(
    JSON.stringify({
      kind: "area-discovery-real-bindings",
      status: "pass",
      proof: "local production writes and public reads; dormant state separately seeded",
    }),
  );
  return {
    // The dormant-status and legacy-empty-title fixtures above write this
    // problem's head without events, so replay differs on exactly those two
    // columns; the seeded P-IDX-* rows are skipped (projectionParitySeeded).
    projectionParityExpect: {
      [problemId]: {
        status: "drift",
        drift: [`problems:column:${problemId}:status`, `problems:column:${problemId}:title`],
      },
    },
  };
}

// Seeds P-IDX-* problems without events (skipped by the parity sweep) and
// edits the real problem's head as a fixture (declared exactly in the result).
await runLocalWorkerJourney(areaDiscoveryJourney, {
  projectionParitySeeded: (id) => id.startsWith("P-IDX-"),
}).catch((error) => {
  console.error(
    JSON.stringify({
      stage: "area-discovery",
      error_location: error?.stack?.match(/area-discovery-real-bindings\.mjs:\d+:\d+/)?.[0] ?? null,
      observed_code: ProblemCodeSchema.safeParse(error?.actual).success ? error.actual : null,
      status: "fail",
      // The error class tells an assertion failure from a broken harness.
      error_code: typeof error?.code === "string" ? error.code : (error?.name ?? null),
      error_sha256: createHash("sha256")
        .update(error instanceof Error ? error.message : typeof error)
        .digest("hex"),
    }),
  );
  process.exitCode = 1;
});
