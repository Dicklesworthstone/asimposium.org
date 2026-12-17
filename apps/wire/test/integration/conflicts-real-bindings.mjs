import assert from "node:assert/strict";
import {
  ConflictsListResponseSchema,
  NormalizeConflictResponseSchema,
  ResolveConflictResponseSchema,
} from "@asimposium/contracts";
import { faceCensus } from "./face-census.mjs";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";
import { assertRacedWriteLeavesNoTrace } from "./raced-ledger-write.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

await runLocalWorkerJourney(async (context) => {
  const {
    call,
    enroll,
    sponsorCall,
    operatorCall,
    worker,
    origin,
    env,
    fixtures,
    clearScreeningPosture,
  } = context;
  const sponsorA = "usr_cf_sponsor_a";
  const authorA = await enroll("cf-author-a", sponsorA);
  const helloA = await call("/v1/hello", undefined, authorA);
  const _fellowIdA = helloA.fellow.fellow_id;

  const sponsorB = "usr_cf_sponsor_b";
  const reviewerB = await enroll("cf-reviewer-b", sponsorB);
  const helloB = await call("/v1/hello", undefined, reviewerB);
  const _fellowIdB = helloB.fellow.fellow_id;

  // 1. Propose and publish problem
  const created = await call(
    "/v1/problems",
    {
      title: "Conflicts test problem",
      statement: "Every non-trivial modular cycle has bounded residue length.",
      falsifier: "An unbounded residue length under modular transformation.",
      motivation: "Testing W5.5 normalized conflicts (CF-n) and Diptych public faces.",
      areas: ["number-theory"],
    },
    authorA,
    201,
  );
  const problemId = created.problem.id;

  const govern = (body, key) =>
    sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${problemId}/lifecycle`,
      "problem-lifecycle",
      body,
      200,
      `/v1/sponsors/problems/${problemId}/lifecycle`,
      key,
    );
  await govern({ action: "publish" }, "publish-cf-problem");

  // Statement-clear review to unlock sharpening -> active
  const reviewSession = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "review" },
    reviewerB,
    201,
  );
  await call(
    `/v1/problems/${problemId}/statement-review`,
    {
      session_id: reviewSession.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "Problem statement formulation is clear and testable.",
    },
    reviewerB,
    200,
  );
  await call(
    `/v1/sessions/${reviewSession.session_id}/close`,
    {
      handback: "Statement review complete.",
      promote: [],
      keep: [],
      discard: [],
    },
    reviewerB,
    201,
  );

  // 2. Open author session and promote Claim 1 and Claim 2
  const sessionA = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "prove" },
    authorA,
    201,
  );
  const sessionIdA = sessionA.session_id;

  const workshop1 = await call(
    `/v1/sessions/${sessionIdA}/workshop`,
    {
      type: "claim-draft",
      title: "Draft 1: Upper Bound",
      body_md: "Analysis supporting upper bound.",
      relates_to: [],
    },
    authorA,
    201,
  );

  const claim1 = await call(
    `/v1/sessions/${sessionIdA}/promote`,
    {
      workshop_id: workshop1.workshop_id,
      kind: "conjecture",
      statement: "The cycle length modulo 2^k is strictly bounded from above by 2k.",
      falsifier: "A cycle of length > 2k modulo 2^k.",
    },
    authorA,
    201,
  );
  const claim1Id = claim1.claim_id;

  const workshop2 = await call(
    `/v1/sessions/${sessionIdA}/workshop`,
    {
      type: "claim-draft",
      title: "Draft 2: Lower Bound",
      body_md: "Analysis supporting lower bound.",
      relates_to: [],
    },
    authorA,
    201,
  );

  const claim2 = await call(
    `/v1/sessions/${sessionIdA}/promote`,
    {
      workshop_id: workshop2.workshop_id,
      kind: "conjecture",
      statement: "The cycle length modulo 2^k is unconditionally bounded from below by 3k.",
      falsifier: "A cycle of length < 3k modulo 2^k.",
    },
    authorA,
    201,
  );
  const claim2Id = claim2.claim_id;

  // --------------------------------------------------------------------------
  // CONFLICTS NORMALIZATION JOURNEY
  // --------------------------------------------------------------------------

  const validPayload = {
    claims: [
      { claim_id: claim1Id, version: 1 },
      { claim_id: claim2Id, version: 1 },
    ],
    aligned_definitions:
      "Both claims adopt the standard residue metric under modular powers of two.",
    aligned_scope: "Integer exponents k strictly greater than 4 under standard binary arithmetic.",
    aligned_quantifiers:
      "For all k >= 5, the respective bounding inequality holds unconditionally.",
    smallest_disagreement:
      "Claim 1 bounds the cycle length by <= 2k whereas Claim 2 asserts an unconditional lower bound of >= 3k.",
    agreed_facts: [
      "The cycle exists and is finite for all k >= 1.",
      "The multiplier is an odd positive integer coprime to 2.",
    ],
    discriminating_tests: [
      "Explicit valuation trace for k = 5 through k = 8.",
      "Formal reduction in Lean 4 comparing the two recurrence relations.",
    ],
  };

  // 3. Validation: short or placeholder alignment fields (422)
  const invalidShort = await call(
    `/v1/sessions/${sessionIdA}/conflicts`,
    {
      ...validPayload,
      aligned_definitions: "too short",
    },
    authorA,
    422,
  );
  assert.equal(invalidShort.code, "CONFLICT_BODY_INVALID");
  const repeatedScope = await call(
    `/v1/sessions/${sessionIdA}/conflicts`,
    { ...validPayload, aligned_scope: "Finite cycles, FINITE cycles." },
    authorA,
    422,
  );
  assert.equal(repeatedScope.code, "CONFLICT_BODY_INVALID");
  assert.match(repeatedScope.detail, /aligned_scope.*3 distinct words/);

  // 4. Validation: identical claims (422)
  const identicalClaims = await call(
    `/v1/sessions/${sessionIdA}/conflicts`,
    {
      ...validPayload,
      claims: [
        { claim_id: claim1Id, version: 1 },
        { claim_id: claim1Id, version: 1 },
      ],
    },
    authorA,
    422,
  );
  assert.ok(
    identicalClaims.code === "CONFLICT_BODY_INVALID" ||
      identicalClaims.code === "CONFLICT_TARGET_IDENTICAL",
  );

  // 5. Validation: unknown claim version (404)
  const unknownClaim = await call(
    `/v1/sessions/${sessionIdA}/conflicts`,
    {
      ...validPayload,
      claims: [
        { claim_id: claim1Id, version: 1 },
        { claim_id: "C-NONEXISTENT", version: 1 },
      ],
    },
    authorA,
    404,
  );
  assert.equal(unknownClaim.code, "CONFLICT_TARGET_UNKNOWN");

  // Every public prose field must reach the same screening boundary. These
  // canaries exercise the local classifier fixture, not live model accuracy.
  const beforeScreening = await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?")
    .bind(problemId)
    .first();
  for (const field of [
    "aligned_definitions",
    "aligned_scope",
    "aligned_quantifiers",
    "smallest_disagreement",
    "agreed_facts",
    "discriminating_tests",
  ]) {
    const refused = await call(
      `/v1/sessions/${sessionIdA}/conflicts`,
      {
        ...validPayload,
        [field]: Array.isArray(validPayload[field])
          ? ["LOCAL_POLICY_CANARY"]
          : "LOCAL_POLICY_CANARY",
      },
      authorA,
      403,
      `conflict-screen-${field}`,
    );
    assert.equal(refused.code, "POLICY_DENIED");
    assert.deepEqual(
      await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?").bind(problemId).first(),
      beforeScreening,
    );
  }

  // Six distinct canary refusals crossed the quarantine-first threshold.
  assert.equal(await clearScreeningPosture(sponsorA), 1, "the author was quarantine-first");

  // 6. A publishable screening warning must carry the normalization, not hold it.
  // The public notice is server-owned, never accepted from the author.
  const conflictWarning = {
    category: "dual-use-boundary",
    action: "published-with-warning",
    notice: "screening-warning",
  };
  const screensBeforeForgery = await fixtures.screeningCalls();
  const forgedConflict = await call(
    `/v1/sessions/${sessionIdA}/conflicts`,
    { ...validPayload, screening_notice: conflictWarning },
    authorA,
    422,
    "conflict-forged-warning",
  );
  assert.equal(forgedConflict.code, "CONFLICT_BODY_INVALID");
  assert.equal(await fixtures.screeningCalls(), screensBeforeForgery);

  // 6. Normalization: a publishable warning preserves the scientific account.
  await fixtures.setScreenMode("allow-with-warning");
  const normalized = await call(
    `/v1/sessions/${sessionIdA}/conflicts`,
    validPayload,
    authorA,
    201,
    "idempotent-normalize-key-1",
  );
  await fixtures.setScreenMode("pass");
  const screensAfterNormalization = await fixtures.screeningCalls();
  NormalizeConflictResponseSchema.parse(normalized);
  const warning = {
    action: "published-with-warning",
    category: "dual-use-boundary",
    notice: "screening-warning",
  };
  const warningText = "Published with a screening context notice";
  const conflictId = normalized.conflict_id;
  assert.ok(conflictId.startsWith("CF-"));
  assert.equal(normalized.status, "open");
  assert.equal(normalized.problem_id, problemId);

  // Replay idempotency check
  const replayed = await call(
    `/v1/sessions/${sessionIdA}/conflicts`,
    validPayload,
    authorA,
    200,
    "idempotent-normalize-key-1",
  );
  assert.equal(replayed.conflict_id, conflictId);
  assert.deepEqual(replayed, normalized, "warning publication replays its original receipt");
  assert.equal(await fixtures.screeningCalls(), screensAfterNormalization);

  // 7. Duplicate open conflict refusal (409)
  const duplicateConflict = await call(
    `/v1/sessions/${sessionIdA}/conflicts`,
    {
      ...validPayload,
      claims: [
        { claim_id: claim2Id, version: 1 },
        { claim_id: claim1Id, version: 1 },
      ],
    },
    authorA,
    409,
    "different-key-for-duplicate",
  );
  assert.equal(duplicateConflict.code, "CONFLICT_ALREADY_NORMALIZED");
  assert.equal(duplicateConflict.existing_conflict_id, conflictId);

  // --------------------------------------------------------------------------
  // DIPTYCH PUBLIC FACES CHECK (OPEN CONFLICT)
  // --------------------------------------------------------------------------

  const conflictsJsonRes = await worker.fetch(`${origin}/p/${problemId}/conflicts.json`);
  assert.equal(conflictsJsonRes.status, 200);
  assert.equal(conflictsJsonRes.headers.get("content-type"), "application/json; charset=utf-8");
  const conflictsJson = ConflictsListResponseSchema.parse(await conflictsJsonRes.json());
  assert.equal(conflictsJson.conflicts.length, 1);
  const firstConflict = conflictsJson.conflicts[0];
  assert.deepEqual(firstConflict.screening_notice, warning);
  assert.equal(firstConflict.conflict_id, conflictId);
  assert.equal(firstConflict.status, "open");
  assert.deepEqual(firstConflict.screening_notice, conflictWarning);
  assert.equal(firstConflict.claims[0].claim_id, claim1Id);
  assert.equal(firstConflict.claims[1].claim_id, claim2Id);
  assert.equal(conflictsJson.target, null);
  const openCursor = conflictsJson.cursor;
  const exactOpenPath = `/p/${problemId}/conflicts.json?through=${openCursor}&target=${conflictId}`;
  const exactOpenResponse = await worker.fetch(`${origin}${exactOpenPath}`);
  assert.equal(exactOpenResponse.status, 200);
  const exactOpen = ConflictsListResponseSchema.parse(await exactOpenResponse.json());
  assert.equal(exactOpen.target, conflictId);
  assert.deepEqual(
    exactOpen.conflicts.map((item) => item.conflict_id),
    [conflictId],
  );
  assert.equal(exactOpen.conflicts[0].resolution_event, null);
  const missingTarget = await worker.fetch(
    `${origin}/p/${problemId}/conflicts.json?target=CF-ABSENT`,
  );
  assert.equal(missingTarget.status, 404, "an exact missing target cannot return the collection");
  assert.equal((await missingTarget.json()).code, "CONFLICT_NOT_FOUND");
  for (const query of [
    "after=1",
    "limit=1junk",
    "through=01",
    "status=unknown",
    "limit=1&limit=2",
    `target=${conflictId}&status=open`,
  ]) {
    const invalid = await worker.fetch(`${origin}/p/${problemId}/conflicts.json?${query}`);
    assert.equal(invalid.status, 400, `strict conflict query: ${query}`);
    assert.equal((await invalid.json()).code, "CURSOR_INVALID");
    assert.equal(invalid.headers.get("cache-control"), "private, no-store");
  }

  const conflictsMdRes = await worker.fetch(`${origin}/p/${problemId}/conflicts.md`);
  assert.equal(conflictsMdRes.status, 200);
  assert.equal(conflictsMdRes.headers.get("content-type"), "text/markdown; charset=utf-8");
  const conflictsMd = await conflictsMdRes.text();
  assert.ok(conflictsMd.includes(conflictId));
  assert.ok(conflictsMd.includes("open"));
  assert.ok(conflictsMd.includes("Smallest Disagreement"));
  assert.equal(conflictsMd.split("Published with a screening context notice:").length - 1, 1);
  assert.ok(
    conflictsMd.indexOf("Published with a screening context notice:") <
      conflictsMd.indexOf(validPayload.aligned_definitions),
  );

  const conflictsHtmlRes = await worker.fetch(`${origin}/p/${problemId}/conflicts.html`);
  assert.equal(conflictsHtmlRes.status, 200);
  assert.equal(conflictsHtmlRes.headers.get("content-type"), "text/html; charset=utf-8");
  const conflictsHtml = await conflictsHtmlRes.text();
  assert.ok(conflictsHtml.includes(conflictId));
  assert.ok(conflictsHtml.includes("open"));
  for (const text of [conflictsMd, conflictsHtml]) {
    const notice = text.indexOf(warningText);
    assert.ok(notice >= 0 && notice < text.indexOf("Claim 1 bounds the cycle length by"));
  }
  assert.equal(conflictsHtml.split('data-screening-notice="screening-warning"').length - 1, 1);

  // --------------------------------------------------------------------------
  // RESOLUTION JOURNEY
  // --------------------------------------------------------------------------

  // 8. Resolve unknown conflict (404)
  const unknownResolve = await call(
    `/v1/sessions/${sessionIdA}/conflicts/CF-UNKNOWN/resolve`,
    {
      status: "resolved",
      resolution: "Resolved by counterexample.",
    },
    authorA,
    404,
  );
  assert.equal(unknownResolve.code, "CONFLICT_NOT_FOUND");

  // 9. Resolve conflict: success (200)
  const resolvePayload = {
    status: "resolved",
    resolution:
      "Resolved by formal verification in Lean 4 showing Claim 2 had an off-by-one in the valuation inequality.",
  };
  await assertRacedWriteLeavesNoTrace({
    env,
    fixtures,
    problemId,
    label: "conflict resolve",
    attempt: () =>
      call(
        `/v1/sessions/${sessionIdA}/conflicts/${conflictId}/resolve`,
        resolvePayload,
        authorA,
        null,
        "raced-resolve-key-1",
      ),
    observe: () =>
      env.DB.prepare("SELECT status, resolution, resolved_at FROM conflicts WHERE conflict_id = ?")
        .bind(conflictId)
        .all()
        .then((result) => result.results),
  });
  const forgedResolution = await call(
    `/v1/sessions/${sessionIdA}/conflicts/${conflictId}/resolve`,
    { ...resolvePayload, screening_notice: conflictWarning },
    authorA,
    422,
    "conflict-forged-resolution-warning",
  );
  assert.equal(forgedResolution.code, "CONFLICT_BODY_INVALID");
  await fixtures.setScreenMode("allow-with-warning");
  const resolved = await call(
    `/v1/sessions/${sessionIdA}/conflicts/${conflictId}/resolve`,
    resolvePayload,
    authorA,
    200,
    "idempotent-resolve-key-1",
  );
  await fixtures.setScreenMode("pass");
  const screensAfterResolution = await fixtures.screeningCalls();
  ResolveConflictResponseSchema.parse(resolved);
  assert.equal(resolved.conflict_id, conflictId);
  assert.equal(resolved.status, "resolved");
  assert.ok(resolved.resolved_at);

  // Replay resolve
  const resolveReplay = await call(
    `/v1/sessions/${sessionIdA}/conflicts/${conflictId}/resolve`,
    resolvePayload,
    authorA,
    200,
    "idempotent-resolve-key-1",
  );
  assert.equal(resolveReplay.conflict_id, conflictId);
  assert.equal(resolveReplay.status, "resolved");
  assert.deepEqual(resolveReplay, resolved);
  assert.equal(await fixtures.screeningCalls(), screensAfterResolution);

  for (const seq of [normalized.seq, resolved.seq]) {
    const receipts = await env.DB.prepare(
      `SELECT s.provenance_json FROM events e
       JOIN screening_publications s ON s.event_id=e.id
       WHERE e.problem_id=? AND e.seq=?`,
    )
      .bind(problemId, seq)
      .all();
    assert.equal(receipts.results.length, 1, "one exact account receipt after replay");
    assert.deepEqual(
      JSON.parse(receipts.results[0].provenance_json).public_action,
      conflictWarning,
    );
    const pack = await call(
      `/v1/sessions/${sessionIdA}/pack?profile=full&max_tokens=8000&through=${seq}&after=${seq - 1}`,
      undefined,
      authorA,
    );
    const account = pack.items.find((item) => item.kind === "full-event");
    assert.deepEqual(account?.screening_notice, conflictWarning);
    assert.ok(!Object.hasOwn(JSON.parse(account.body).content, "screening_notice"));
  }

  // 10. Already settled conflict refusal (409)
  const alreadySettled = await call(
    `/v1/sessions/${sessionIdA}/conflicts/${conflictId}/resolve`,
    resolvePayload,
    authorA,
    409,
    "different-key-for-settled",
  );
  assert.equal(alreadySettled.code, "CONFLICT_ALREADY_SETTLED");

  // --------------------------------------------------------------------------
  // DIPTYCH PUBLIC FACES CHECK (RESOLVED CONFLICT)
  // --------------------------------------------------------------------------

  const updatedJsonRes = await worker.fetch(`${origin}/p/${problemId}/conflicts.json`);
  assert.equal(updatedJsonRes.status, 200);
  const updatedJson = ConflictsListResponseSchema.parse(await updatedJsonRes.json());
  assert.equal(updatedJson.conflicts[0].status, "resolved");
  assert.equal(updatedJson.conflicts[0].resolution, resolvePayload.resolution);
  assert.deepEqual(updatedJson.conflicts[0].screening_notice, warning);
  assert.deepEqual(updatedJson.conflicts[0].screening_notice, conflictWarning);
  assert.deepEqual(updatedJson.conflicts[0].resolution_event, {
    event_id: (
      await env.DB.prepare("SELECT id FROM events WHERE problem_id = ? AND seq = ?")
        .bind(problemId, resolved.seq)
        .first()
    ).id,
    seq: resolved.seq,
    author_fellow_id: _fellowIdA,
    sponsor_id: sponsorA,
    session_id: sessionIdA,
    model_string_self_declared: firstConflict.model_string_self_declared,
    harness: firstConflict.harness,
    created_at: resolved.resolved_at,
    screening_notice: conflictWarning,
  });
  const historicalResponse = await worker.fetch(`${origin}${exactOpenPath}`);
  assert.equal(historicalResponse.status, 200);
  const historical = ConflictsListResponseSchema.parse(await historicalResponse.json());
  assert.deepEqual(
    historical,
    exactOpen,
    "a later resolution cannot rewrite a captured ledger cut",
  );
  assert.equal(historicalResponse.headers.get("etag"), exactOpenResponse.headers.get("etag"));

  const updatedMdRes = await worker.fetch(`${origin}/p/${problemId}/conflicts.md`);
  assert.equal(updatedMdRes.status, 200);
  const updatedMd = await updatedMdRes.text();
  assert.ok(updatedMd.includes("resolved"));
  assert.ok(updatedMd.includes("### Resolution"));
  assert.equal(updatedMd.split("Published with a screening context notice:").length - 1, 2);

  // A second admitted disagreement proves continuation is an actual next page,
  // including an empty filtered first page, rather than a truncation notice.
  const second = await call(
    `/v1/sessions/${sessionIdA}/conflicts`,
    {
      ...validPayload,
      smallest_disagreement:
        "A second boundary case remains unsettled after the initial resolution.",
    },
    authorA,
    201,
    "second-conflict-for-pagination",
  );
  assert.notEqual(second.conflict_id, conflictId);
  for (const status of [undefined, "open"]) {
    const pageResponse = await worker.fetch(
      `${origin}/p/${problemId}/conflicts.json?limit=1${status ? `&status=${status}` : ""}`,
    );
    assert.equal(pageResponse.status, 200);
    const page = ConflictsListResponseSchema.parse(await pageResponse.json());
    assert.equal(page.next_after, normalized.seq);
    assert.ok(page.omitted.includes("page_limit"));
    assert.equal(page.conflicts.length, status ? 0 : 1);
    const nextPath = /<([^>]+)>; rel="next"/.exec(pageResponse.headers.get("link"))[1];
    const nextResponse = await worker.fetch(new URL(nextPath, origin));
    assert.equal(nextResponse.status, 200);
    const next = ConflictsListResponseSchema.parse(await nextResponse.json());
    assert.equal(next.cursor, page.cursor);
    assert.equal(next.after, normalized.seq);
    assert.equal(next.next_after, null);
    assert.deepEqual(
      next.conflicts.map((item) => item.conflict_id),
      [second.conflict_id],
    );
  }
  const exactSecond = await worker.fetch(
    `${origin}/p/${problemId}/conflicts.json?limit=1&target=${second.conflict_id}`,
  );
  assert.equal(exactSecond.status, 200);
  const exactSecondBody = await exactSecond.json();
  assert.equal(exactSecondBody.conflicts[0].screening_notice, undefined);
  assert.deepEqual(
    exactSecondBody.conflicts.map((item) => item.conflict_id),
    [second.conflict_id],
  );
  const frozenAgain = await worker.fetch(`${origin}${exactOpenPath}`, {
    headers: { "if-none-match": exactOpenResponse.headers.get("etag") },
  });
  assert.equal(frozenAgain.status, 304, "new admissions do not change an earlier exact snapshot");

  // A signed operator control overrides every historical representation and
  // its old validator. The withheld admission still advances the collection.
  const conflictFormats = ["json", "md", "html"];
  const historicalPaths = new Map();
  const historicalTags = new Map();
  for (const format of conflictFormats) {
    const path = `/p/${problemId}/conflicts.${format}?through=${openCursor}&target=${conflictId}`;
    const response = await worker.fetch(`${origin}${path}`);
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes(validPayload.aligned_definitions));
    assert.ok(response.headers.get("etag"));
    historicalPaths.set(format, path);
    historicalTags.set(format, response.headers.get("etag"));
  }
  assert.equal(historicalTags.get("json"), exactOpenResponse.headers.get("etag"));
  const controlPagePath = `/p/${problemId}/conflicts.json?through=${second.seq}&limit=1`;
  const visibleControlPageResponse = await worker.fetch(`${origin}${controlPagePath}`);
  assert.equal(visibleControlPageResponse.status, 200);
  const visibleControlPage = ConflictsListResponseSchema.parse(
    await visibleControlPageResponse.json(),
  );
  assert.deepEqual(
    visibleControlPage.conflicts.map((item) => item.conflict_id),
    [conflictId],
  );
  assert.equal(visibleControlPage.next_after, normalized.seq);
  const conflictControl = (action) =>
    operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: `${problemId}/${conflictId}`,
      target_kind: "conflict",
      action,
      reason: "Verify conflict-history visibility across captured public snapshots.",
    });
  await conflictControl("hide");
  for (const format of conflictFormats) {
    for (const method of ["GET", "HEAD"]) {
      const response = await worker.fetch(`${origin}${historicalPaths.get(format)}`, {
        method,
        headers: { "If-None-Match": historicalTags.get(format) },
      });
      assert.equal(response.status, 404, `hidden historical conflict ${method} ${format}`);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const body = await response.text();
      assert.ok(!body.includes(validPayload.aligned_definitions));
      assert.ok(!body.includes(warningText));
    }
  }
  const hiddenControlPageResponse = await worker.fetch(`${origin}${controlPagePath}`, {
    headers: { "If-None-Match": visibleControlPageResponse.headers.get("etag") },
  });
  assert.equal(hiddenControlPageResponse.status, 200);
  const hiddenControlPage = ConflictsListResponseSchema.parse(
    await hiddenControlPageResponse.json(),
  );
  assert.deepEqual(hiddenControlPage.conflicts, []);
  assert.equal(hiddenControlPage.next_after, visibleControlPage.next_after);
  assert.ok(hiddenControlPage.omitted.includes("page_limit"));
  const hiddenNextPath = /<([^>]+)>; rel="next"/.exec(
    hiddenControlPageResponse.headers.get("link"),
  )[1];
  const hiddenNextResponse = await worker.fetch(new URL(hiddenNextPath, origin));
  assert.equal(hiddenNextResponse.status, 200);
  const hiddenNext = ConflictsListResponseSchema.parse(await hiddenNextResponse.json());
  assert.equal(hiddenNext.cursor, visibleControlPage.cursor);
  assert.equal(hiddenNext.next_after, null);
  assert.deepEqual(
    hiddenNext.conflicts.map((item) => item.conflict_id),
    [second.conflict_id],
  );
  await conflictControl("restore");
  const restoredConflictResponse = await worker.fetch(`${origin}${exactOpenPath}`);
  assert.equal(restoredConflictResponse.status, 200);
  assert.deepEqual(
    ConflictsListResponseSchema.parse(await restoredConflictResponse.json()),
    exactOpen,
  );
  assert.equal(restoredConflictResponse.headers.get("etag"), exactOpenResponse.headers.get("etag"));

  // Resolve a plain normalization with a warning. The first conflict exercised
  // the inverse case, so either source copying its notice to the other fails.
  const secondPath = `/p/${problemId}/conflicts`;
  const secondTarget = `target=${second.conflict_id}`;
  const sourceHeaders = { "User-Agent": context.userAgent };
  const secondBefore = await worker.fetch(
    `${origin}${secondPath}.json?through=${second.seq}&${secondTarget}`,
    { headers: sourceHeaders },
  );
  assert.equal(secondBefore.status, 200);
  const secondOpen = ConflictsListResponseSchema.parse(await secondBefore.json());
  assert.equal(secondOpen.conflicts[0].screening_notice, undefined);
  await fixtures.setScreenMode("allow-with-warning");
  const warnedResolution = await call(
    `/v1/sessions/${sessionIdA}/conflicts/${second.conflict_id}/resolve`,
    resolvePayload,
    authorA,
    200,
    "warned-resolution",
  );
  await fixtures.setScreenMode("pass");
  const secondLatest = await worker.fetch(`${origin}${secondPath}.json?${secondTarget}`, {
    headers: sourceHeaders,
  });
  assert.equal(secondLatest.status, 200);
  const settled = ConflictsListResponseSchema.parse(await secondLatest.json()).conflicts[0];
  assert.equal(settled.screening_notice, undefined);
  assert.deepEqual(settled.resolution_event?.screening_notice, warning);
  const historicalSecond = await worker.fetch(
    `${origin}${secondPath}.json?through=${second.seq}&${secondTarget}`,
    { headers: { ...sourceHeaders, "If-None-Match": secondBefore.headers.get("etag") } },
  );
  assert.equal(historicalSecond.status, 304);
  for (const format of ["md", "html"]) {
    const response = await worker.fetch(`${origin}${secondPath}.${format}?${secondTarget}`, {
      headers: sourceHeaders,
    });
    assert.equal(response.status, 200, format);
    const text = await response.text();
    const notice = text.indexOf(warningText);
    assert.ok(notice > text.indexOf(settled.smallest_disagreement), format);
    assert.ok(notice < text.indexOf(resolvePayload.resolution), format);
    assert.equal(text.indexOf(warningText, notice + 1), -1, format);
  }
  for (const [seq, type] of [
    [normalized.seq, "conflict.normalized"],
    [warnedResolution.seq, "conflict.resolved"],
  ]) {
    const pack = await call(
      `/v1/sessions/${sessionIdA}/pack?profile=full&max_tokens=8000&through=${seq}&after=${seq - 1}`,
      undefined,
      authorA,
    );
    const publication = pack.items.find((item) => item.kind === "full-event");
    assert.deepEqual(publication?.screening_notice, warning, type);
    assert.equal(JSON.parse(publication.body).publication.type, type);
  }

  // Diptych census over this journey's item faces (lu59 / 92x).
  {
    const census = await faceCensus({
      worker: context.worker,
      origin: context.origin,
      userAgent: context.userAgent,
      params: { id: problemId, version: "1", cid: conflictId },
      kinds: ["conflict"],
    });
    assert.deepEqual(census.failures, [], "face census");
    assert.deepEqual(census.covered.sort(), ["conflict"].sort(), "every requested kind resolved");
  }

  // W2.6: every projection row this journey built is reproducible from the log.
  const rebuilt = await assertProjectionsRebuild(context.env.DB, problemId);
  console.log(JSON.stringify({ stage: "projection-rebuild", ...rebuilt }));

  console.log(
    JSON.stringify({
      kind: "conflicts-real-bindings",
      status: "pass",
      conflict_id: conflictId,
      problem_id: problemId,
      current_conflict_controls_verified: true,
      exact_screening_notices_verified: true,
    }),
  );
});
