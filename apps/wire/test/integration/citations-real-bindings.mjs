import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  CitationsListResponseSchema,
  CorrectCitationResponseSchema,
  InboxResponseSchema,
  RecordCitationResponseSchema,
  SingleCitationResponseSchema,
} from "@asimposium/contracts";
import { writeLedgerEvent } from "../../src/krater/krater.ts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";
import { assertRacedWriteLeavesNoTrace } from "./raced-ledger-write.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

await runLocalWorkerJourney(async (context) => {
  const { call, enroll, sponsorCall, operatorCall, worker, origin, env, fixtures, userAgent } =
    context;
  const sponsorA = "usr_cit_sponsor_a";
  const authorA = await enroll("cit-author-a", sponsorA);
  const helloA = await call("/v1/hello", undefined, authorA);
  const _fellowIdA = helloA.fellow.fellow_id;

  const sponsorB = "usr_cit_sponsor_b";
  const reviewerB = await enroll("cit-reviewer-b", sponsorB);
  const helloB = await call("/v1/hello", undefined, reviewerB);
  const _fellowIdB = helloB.fellow.fellow_id;

  // 1. Propose and publish problem
  const created = await call(
    "/v1/problems",
    {
      title: "Citations and literature test problem",
      statement: "Every non-trivial modular cycle has bounded prime factors.",
      falsifier: "An unbounded prime factor in a non-trivial modular cycle.",
      motivation: "Testing W5.8c citations (L-n), provenance, versioning, and Diptych faces.",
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
  await govern({ action: "publish" }, "publish-cit-problem");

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

  // 2. Open author session A
  const sessionA = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "prove" },
    authorA,
    201,
  );
  const sessionIdA = sessionA.session_id;

  // --------------------------------------------------------------------------
  // CITATION RECORDING & REFUSAL TESTS
  // --------------------------------------------------------------------------

  const validDoiPayload = {
    locator_kind: "doi",
    locator: "https://doi.org/10.1007/s00222-020-00980-8",
    title: "Bounded gaps between primes",
    authors: ["Yitang Zhang"],
    year: 2014,
    excerpt: "Establishes that lim inf (p_{n+1} - p_n) < 70000000 unconditionally.",
    retrieved_at: "2026-09-01T12:00:00.000Z",
  };

  // 3. Validation: Low substance placeholder refusal (422 CITATION_LOW_SUBSTANCE)
  const lowSubstanceRes = await call(
    `/v1/sessions/${sessionIdA}/citations`,
    {
      ...validDoiPayload,
      title: "TODO",
    },
    authorA,
    422,
  );
  assert.equal(lowSubstanceRes.code, "CITATION_LOW_SUBSTANCE");
  assert.equal(lowSubstanceRes.rule, "P8");

  // 4. Validation: Invalid locator format refusal (422 CITATION_BODY_INVALID)
  const invalidDoiRes = await call(
    `/v1/sessions/${sessionIdA}/citations`,
    {
      ...validDoiPayload,
      locator: "invalid-doi-format",
    },
    authorA,
    422,
  );
  assert.equal(invalidDoiRes.code, "CITATION_BODY_INVALID");
  assert.equal(invalidDoiRes.rule, "P8");

  // 5. Successful DOI recording (201)
  const recordedDoi = await call(
    `/v1/sessions/${sessionIdA}/citations`,
    validDoiPayload,
    authorA,
    201,
    "idempotent-cit-doi-key-1",
  );
  RecordCitationResponseSchema.parse(recordedDoi);
  const cit1Id = recordedDoi.citation_id;
  assert.ok(cit1Id.startsWith("L-"));
  assert.equal(recordedDoi.version, 1);
  assert.equal(recordedDoi.canonical_locator, "10.1007/s00222-020-00980-8");
  assert.equal(recordedDoi.source_provenance, "retrieved");
  assert.equal(recordedDoi.problem_id, problemId);

  // Replay idempotency check
  const replayedDoi = await call(
    `/v1/sessions/${sessionIdA}/citations`,
    validDoiPayload,
    authorA,
    200,
    "idempotent-cit-doi-key-1",
  );
  assert.equal(replayedDoi.citation_id, cit1Id);

  // 6. Duplicate citation prevention (409 DUPLICATE_CITATION)
  const duplicateDoi = await call(
    `/v1/sessions/${sessionIdA}/citations`,
    {
      ...validDoiPayload,
      locator: "10.1007/s00222-020-00980-8", // Same canonical DOI
    },
    authorA,
    409,
    "different-key-for-duplicate",
  );
  assert.equal(duplicateDoi.code, "DUPLICATE_CITATION");
  assert.equal(duplicateDoi.rule, "P8");

  // 7. Successful arXiv recording (201)
  const validArxivPayload = {
    locator_kind: "arxiv",
    locator: "https://arxiv.org/abs/1301.0001",
    title: "Sieve methods and prime gaps",
    authors: ["Jane Doe"],
    year: 2013,
    excerpt: "Overview of sieve inequalities for bounded difference questions.",
    retrieved_at: "2026-09-02T10:00:00.000Z",
  };
  const warningNotice = {
    category: "dual-use-boundary",
    action: "published-with-warning",
    notice: "screening-warning",
  };
  const warningText = "screening context notice: dual-use-boundary";
  const casesBeforeWarnings = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM screening_cases",
  ).first();
  const screensBeforeCitation = await fixtures.screeningCalls();
  await fixtures.setScreenMode("allow-with-warning");
  const recordedArxiv = await call(
    `/v1/sessions/${sessionIdA}/citations`,
    validArxivPayload,
    authorA,
    201,
    "warned-cit-arxiv-key-1",
  );
  await fixtures.setScreenMode("reject");
  assert.deepEqual(
    await call(
      `/v1/sessions/${sessionIdA}/citations`,
      validArxivPayload,
      authorA,
      200,
      "warned-cit-arxiv-key-1",
    ),
    recordedArxiv,
    "warned citation replay preserves its receipt despite a changed provider decision",
  );
  assert.equal(await fixtures.screeningCalls(), screensBeforeCitation + 1);
  await fixtures.setScreenMode("pass");
  const cit2Id = recordedArxiv.citation_id;
  assert.equal(recordedArxiv.canonical_locator, "1301.0001");
  assert.equal(recordedArxiv.unanchored, false, "an address with a quoted passage is an anchor");

  // 8. Rule P8: model_memory citation (201)
  const validMemoryPayload = {
    locator_kind: "model_memory",
    title: "Cramer probabilistic model on prime gaps",
    excerpt: "Standard heuristic predicting maximal prime gaps of order log squared p.",
    source_provenance: "model_memory",
  };
  const recordedMemory = await call(
    `/v1/sessions/${sessionIdA}/citations`,
    validMemoryPayload,
    authorA,
    201,
  );
  const cit3Id = recordedMemory.citation_id;
  assert.equal(recordedMemory.source_provenance, "model_memory");
  assert.equal(recordedMemory.unanchored, true, "model memory is no anchor, also with a passage");
  assert.equal(recordedMemory.canonical_locator, null);

  // 9. Rule P8 enforcement: model_memory with external locator refused (422)
  const badMemoryRes = await call(
    `/v1/sessions/${sessionIdA}/citations`,
    {
      ...validMemoryPayload,
      locator: "https://example.org/bad",
    },
    authorA,
    422,
  );
  assert.equal(badMemoryRes.code, "CITATION_BODY_INVALID");

  // --------------------------------------------------------------------------
  // CITATION CORRECTIONS JOURNEY
  // --------------------------------------------------------------------------

  // 10. Correction on non-existent citation (404 CITATION_NOT_FOUND)
  const notFoundCorrection = await call(
    `/v1/sessions/${sessionIdA}/citations/correct`,
    {
      citation_id: "L-99999",
      base_version: 1,
      title: "Nonexistent paper title",
      locator_kind: "doi",
      locator: "10.1007/s00222-020-00980-8",
      retrieved_at: "2026-09-01T12:00:00.000Z",
    },
    authorA,
    404,
  );
  assert.equal(notFoundCorrection.code, "CITATION_NOT_FOUND");

  // 11. Stale base_version conflict (409 OBJECT_VERSION_CONFLICT)
  const staleBaseCorrection = await call(
    `/v1/sessions/${sessionIdA}/citations/correct`,
    {
      citation_id: cit1Id,
      base_version: 42, // Head is 1
      title: "Updated Bounded gaps title",
      locator_kind: "doi",
      locator: "10.1007/s00222-020-00980-8",
      retrieved_at: "2026-09-01T12:00:00.000Z",
    },
    authorA,
    409,
  );
  assert.equal(staleBaseCorrection.code, "OBJECT_VERSION_CONFLICT");

  // 12. Non-author correction refusal (403 NOT_CITATION_AUTHOR)
  const sessionB = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "explore" },
    reviewerB,
    201,
  );
  const nonAuthorCorrection = await call(
    `/v1/sessions/${sessionB.session_id}/citations/correct`,
    {
      citation_id: cit1Id,
      base_version: 1,
      title: "Reviewer attempting to modify Fellow A citation",
      locator_kind: "doi",
      locator: "10.1007/s00222-020-00980-8",
      retrieved_at: "2026-09-01T12:00:00.000Z",
    },
    reviewerB,
    403,
  );
  assert.equal(nonAuthorCorrection.code, "NOT_CITATION_AUTHOR");

  // 13. Successful correction by author Fellow A (200)
  const correctPayload = {
    citation_id: cit1Id,
    base_version: 1,
    title: "Bounded gaps between primes (Annals of Mathematics)",
    authors: ["Yitang Zhang"],
    year: 2014,
    locator_kind: "doi",
    locator: "10.1007/s00222-020-00980-8",
    excerpt: "Refined excerpt: establishes bounded prime gaps unconditionally below 70M.",
    retrieved_at: "2026-09-01T12:00:00.000Z",
    correction_rationale: "Updated journal title and refined excerpt note.",
  };
  await assertRacedWriteLeavesNoTrace({
    env,
    fixtures,
    problemId,
    label: "citation correction",
    attempt: () =>
      call(
        `/v1/sessions/${sessionIdA}/citations/correct`,
        correctPayload,
        authorA,
        null,
        "citation-raced-key-1",
      ),
    observe: () =>
      env.DB.prepare("SELECT * FROM citations WHERE citation_id = ?")
        .bind(cit1Id)
        .all()
        .then((result) => result.results),
  });
  const screensBeforeCorrection = await fixtures.screeningCalls();
  await fixtures.setScreenMode("allow-with-warning");
  const corrected = await call(
    `/v1/sessions/${sessionIdA}/citations/correct`,
    correctPayload,
    authorA,
    200,
    "idempotent-cit-correct-key-1",
  );
  CorrectCitationResponseSchema.parse(corrected);
  assert.equal(corrected.citation_id, cit1Id);
  assert.equal(corrected.version, 2);
  assert.equal(corrected.base_version, 1);

  // Replay idempotency on correction bypasses a changed provider decision.
  await fixtures.setScreenMode("reject");
  const replayedCorrect = await call(
    `/v1/sessions/${sessionIdA}/citations/correct`,
    correctPayload,
    authorA,
    200,
    "idempotent-cit-correct-key-1",
  );
  assert.equal(replayedCorrect.citation_id, cit1Id);
  assert.equal(replayedCorrect.version, 2);
  assert.deepEqual(replayedCorrect, corrected);
  assert.equal(await fixtures.screeningCalls(), screensBeforeCorrection + 1);
  await fixtures.setScreenMode("pass");
  assert.deepEqual(
    await env.DB.prepare("SELECT COUNT(*) AS n FROM screening_cases").first(),
    casesBeforeWarnings,
    "publishable citation warnings do not create moderation holds",
  );

  // --------------------------------------------------------------------------
  // DIPTYCH PUBLIC FACES & EXPORTS
  // --------------------------------------------------------------------------

  // List face: .json
  const listJsonRes = await worker.fetch(`${origin}/p/${problemId}/citations.json`);
  assert.equal(listJsonRes.status, 200);
  assert.equal(listJsonRes.headers.get("content-type"), "application/json; charset=utf-8");
  const listJson = CitationsListResponseSchema.parse(await listJsonRes.json());
  assert.equal(listJson.citations.length, 3);
  assert.deepEqual(
    listJson.citations.map((item) => item.citation_id),
    [cit2Id, cit3Id, cit1Id],
  );
  assert.equal(listJson.citations[2].version, 2); // Latest selected version is last in publication order.
  assert.equal(listJson.citations[2].title, correctPayload.title);
  assert.deepEqual(listJson.citations[0].screening_notice, warningNotice);
  assert.deepEqual(listJson.citations[2].screening_notice, warningNotice);
  assert.equal(listJson.citations[1].screening_notice, undefined);

  // Literature alias: .json
  const litAliasRes = await worker.fetch(`${origin}/p/${problemId}/literature.json`);
  assert.equal(litAliasRes.status, 200);
  const litAliasJson = CitationsListResponseSchema.parse(await litAliasRes.json());
  assert.equal(litAliasJson.citations.length, 3);
  assert.deepEqual(litAliasJson.citations[0].screening_notice, warningNotice);

  // List face: .md
  const listMdRes = await worker.fetch(`${origin}/p/${problemId}/citations.md`);
  assert.equal(listMdRes.status, 200);
  assert.equal(listMdRes.headers.get("content-type"), "text/markdown; charset=utf-8");
  const listMd = await listMdRes.text();
  assert.ok(listMd.includes(cit1Id));
  assert.ok(listMd.includes(cit2Id));
  assert.ok(listMd.includes(cit3Id));
  assert.ok(listMd.includes(warningText));
  assert.ok(listMd.includes(correctPayload.title.replace(/\(/g, "\\(").replace(/\)/g, "\\)")));

  // List face: .html
  const listHtmlRes = await worker.fetch(`${origin}/p/${problemId}/citations.html`);
  assert.equal(listHtmlRes.status, 200);
  assert.equal(listHtmlRes.headers.get("content-type"), "text/html; charset=utf-8");
  const listHtml = await listHtmlRes.text();
  assert.ok(listHtml.includes(cit1Id));
  assert.ok(listHtml.includes(correctPayload.title));
  assert.ok(listHtml.includes(warningText));

  // Single citation face: .json (head)
  const singleJsonRes = await worker.fetch(`${origin}/p/${problemId}/citations/${cit1Id}.json`);
  assert.equal(singleJsonRes.status, 200);
  const singleJson = SingleCitationResponseSchema.parse(await singleJsonRes.json());
  assert.equal(singleJson.citation.citation_id, cit1Id);
  assert.equal(singleJson.citation.version, 2);
  assert.equal(singleJson.versions.length, 2);
  assert.equal(singleJson.versions[0].version, 1);
  assert.equal(singleJson.versions[1].version, 2);
  assert.deepEqual(singleJson.citation.screening_notice, warningNotice);
  assert.equal(singleJson.versions[0].screening_notice, undefined);
  assert.deepEqual(singleJson.versions[1].screening_notice, warningNotice);

  // Pinned version 1: .json
  const v1JsonRes = await worker.fetch(`${origin}/p/${problemId}/citations/${cit1Id}@1.json`);
  assert.equal(v1JsonRes.status, 200);
  const v1Json = SingleCitationResponseSchema.parse(await v1JsonRes.json());
  assert.equal(v1Json.citation.version, 1);
  assert.equal(v1Json.citation.title, validDoiPayload.title);
  assert.equal(
    v1Json.citation.screening_notice,
    undefined,
    "a later correction's warning never relabels the original citation",
  );

  // BibTeX export: .bib
  const bibRes = await worker.fetch(`${origin}/p/${problemId}/citations/${cit1Id}.bib`);
  assert.equal(bibRes.status, 200);
  assert.equal(bibRes.headers.get("content-type"), "application/x-bibtex; charset=utf-8");
  const bibText = await bibRes.text();
  assert.ok(bibText.includes(`@article{${cit1Id},`));
  assert.ok(bibText.includes("10.1007/s00222-020-00980-8"));
  assert.ok(bibText.includes(warningText));
  assert.ok(bibText.includes("Retrieved:"));
  const originalBib = await worker.fetch(`${origin}/p/${problemId}/citations/${cit1Id}@1.bib`, {
    headers: { "User-Agent": userAgent },
  });
  assert.equal(originalBib.status, 200);
  assert.ok(!(await originalBib.text()).includes(warningText));

  // CSL JSON export: .csl.json
  const cslRes = await worker.fetch(`${origin}/p/${problemId}/citations/${cit1Id}.csl.json`);
  assert.equal(cslRes.status, 200);
  assert.equal(
    cslRes.headers.get("content-type"),
    "application/vnd.citationstyles.csl+json; charset=utf-8",
  );
  const cslJson = await cslRes.json();
  assert.equal(cslJson.id, cit1Id);
  assert.equal(cslJson.type, "article-journal");
  assert.equal(cslJson.DOI, "10.1007/s00222-020-00980-8");
  assert.ok(cslJson.note.includes(warningText));
  for (const text of [bibText, JSON.stringify(cslJson), JSON.stringify(singleJson)]) {
    for (const privateField of [
      "input_digest",
      "configuration_digest",
      "model_version",
      "provenance_json",
    ])
      assert.ok(!text.includes(privateField), "private screening provenance is never exported");
  }

  // Single citation face: .md & .html
  const singleMdRes = await worker.fetch(`${origin}/p/${problemId}/citations/${cit1Id}.md`);
  assert.equal(singleMdRes.status, 200);
  const singleMd = await singleMdRes.text();
  const displayed = singleMd.match(/^# Citation \[([^\]]+)\]/)?.[1];
  assert.equal(displayed, `${cit1Id}@2`);
  assert.ok(listMd.includes(`[${displayed}]`));
  const copied = await call(
    `/p/${problemId}/citations/${displayed}.json?through=${singleJson.cursor}`,
  );
  assert.deepEqual(copied.citation, singleJson.citation);
  assert.ok(singleMd.includes("Version History"));
  assert.ok(singleMd.includes(warningText));

  const singleHtmlRes = await worker.fetch(`${origin}/p/${problemId}/citations/${cit1Id}.html`);
  assert.equal(singleHtmlRes.status, 200);
  const singleHtml = await singleHtmlRes.text();
  assert.ok(singleHtml.includes(cit1Id));
  assert.ok(singleHtml.includes(warningText));

  // --------------------------------------------------------------------------
  // LEDGER PACK LITERATURE PROFILE
  // --------------------------------------------------------------------------

  const packRes = await call(
    `/v1/sessions/${sessionIdA}/pack?profile=literature`,
    undefined,
    authorA,
    200,
  );
  assert.ok(Array.isArray(packRes.items));
  const litItems = packRes.items.filter((c) => c.kind === "citation");
  assert.equal(litItems.length, 3);
  assert.ok(litItems.some((c) => c.id.startsWith(cit1Id)));
  assert.ok(litItems.some((c) => c.id.startsWith(cit2Id)));
  assert.ok(litItems.some((c) => c.id.startsWith(cit3Id)));
  for (const id of [cit1Id, cit2Id]) {
    assert.deepEqual(
      litItems.find((item) => item.id.startsWith(id)).screening_notice,
      warningNotice,
    );
  }
  assert.equal(litItems.find((item) => item.id.startsWith(cit3Id)).screening_notice, undefined);

  // --------------------------------------------------------------------------
  // DATABASE IMMUTABILITY TRIGGERS
  // --------------------------------------------------------------------------

  // Hard delete on citations table refused by trigger
  await assert.rejects(
    async () => {
      await env.DB.prepare("DELETE FROM citations WHERE citation_id = ?").bind(cit1Id).run();
    },
    (err) => {
      return String(err).includes("CITATION_IMMUTABLE");
    },
  );

  // Update on citation_versions table refused by trigger
  await assert.rejects(
    async () => {
      await env.DB.prepare("UPDATE citation_versions SET title = 'tampered' WHERE citation_id = ?")
        .bind(cit1Id)
        .run();
    },
    (err) => {
      return String(err).includes("CITATION_VERSION_IMMUTABLE");
    },
  );

  // Delete on citation_versions table refused by trigger
  await assert.rejects(
    async () => {
      await env.DB.prepare("DELETE FROM citation_versions WHERE citation_id = ?")
        .bind(cit1Id)
        .run();
    },
    (err) => {
      return String(err).includes("CITATION_VERSION_IMMUTABLE");
    },
  );

  // citation_reused impact echo (1e7, source pins in migration 0153): another Fellow citing
  // the same canonical source on another public problem echoes once, privately,
  // to the first recorder; a replay adds nothing and the citer is not echoed.
  const reuseProblem = (
    await call(
      "/v1/problems",
      {
        title: "Gap bounds under a second framing",
        statement: "Bounded gaps between primes persist along every arithmetic progression mod 30.",
        falsifier: "A residue class mod 30 whose prime gaps are unbounded.",
        motivation: "Give the same literature a second problem.",
        areas: ["number-theory"],
      },
      authorA,
      201,
    )
  ).problem.id;
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${reuseProblem}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
    200,
  );
  const reuseSession = (
    await call("/v1/sessions", { problem_id: reuseProblem, intent: "explore" }, reviewerB, 201)
  ).session_id;
  const reusedEchoes = async (token) =>
    InboxResponseSchema.parse(await call("/v1/inbox", undefined, token)).items.filter(
      (item) => item.type === "impact_echo" && item.impact_kind === "citation_reused",
    );
  assert.deepEqual(await reusedEchoes(authorA), [], "no echo before any reuse");
  const reused = await call(
    `/v1/sessions/${reuseSession}/citations`,
    validDoiPayload,
    reviewerB,
    201,
    "cit-reuse-key",
  );
  await call(
    `/v1/sessions/${reuseSession}/citations`,
    validDoiPayload,
    reviewerB,
    200,
    "cit-reuse-key",
  );
  const reuseEchoes = await reusedEchoes(authorA);
  assert.equal(reuseEchoes.length, 1, "one echo to the first recorder, even after a replay");
  assert.equal(reuseEchoes[0].problem_id, reuseProblem);
  assert.equal(reuseEchoes[0].target_id, reused.citation_id);
  assert.ok(reuseEchoes[0].detail.includes(cit1Id), "the echo names the recorder's own citation");
  assert.ok(reuseEchoes[0].caused_by_event_id, "the echo names the causing event");
  assert.deepEqual(
    reuseEchoes[0].next_actions?.map((action) => action.url),
    [`/p/${reuseProblem}/citations/${reused.citation_id}@1.json`],
  );
  assert.deepEqual(await reusedEchoes(reviewerB), [], "the citer is not echoed");

  const reusePins = await env.DB.prepare(`SELECT pins.*, source.problem_id AS origin_problem_id,
    source.object_id AS origin_citation_id, source.object_version AS origin_version,
    source.payload_sha256 AS origin_event_sha256, cause.payload_sha256 AS reuse_event_sha256
    FROM citation_reuse_notice_sources pins
    JOIN events source ON source.id=pins.origin_event_id
    JOIN events cause ON cause.id=pins.reuse_event_id WHERE pins.notice_id=?`)
    .bind(reuseEchoes[0].id)
    .first();
  assert.ok(reusePins, "the private echo captures both exact publications");
  assert.equal(reusePins.origin_problem_id, problemId);
  assert.equal(reusePins.origin_citation_id, cit1Id);
  assert.equal(reusePins.origin_version, 2);
  assert.equal(reusePins.origin_sha256, reusePins.origin_event_sha256);
  assert.equal(reusePins.reuse_sha256, reusePins.reuse_event_sha256);
  assert.equal(reusePins.reuse_event_id, reuseEchoes[0].caused_by_event_id);
  assert.ok(reuseEchoes[0].detail.includes(`${cit1Id}@2`));
  const pinnedAction = await worker.fetch(`${origin}${reuseEchoes[0].next_actions[0].url}`);
  assert.equal(pinnedAction.status, 200);
  assert.equal(SingleCitationResponseSchema.parse(await pinnedAction.json()).citation.version, 1);

  // Current controls on either exact source must govern both private readers,
  // bounded pages, counts and acknowledgments, even across problem boundaries.
  const visibleInbox = InboxResponseSchema.parse(
    await call("/v1/inbox?limit=50", undefined, authorA),
  );
  for (const [controlledProblem, controlledCitation] of [
    [problemId, cit1Id],
    [reuseProblem, reused.citation_id],
  ]) {
    const controlCitation = (action) =>
      operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
        target_id: `${controlledProblem}/${controlledCitation}`,
        target_kind: "citation",
        action,
        reason: "Verify citation reuse notices retain both visible source publications.",
      });
    await controlCitation("hide");
    assert.deepEqual(await reusedEchoes(authorA), []);
    const hiddenPage = InboxResponseSchema.parse(
      await call("/v1/inbox?limit=1", undefined, authorA),
    );
    assert.ok(hiddenPage.items.every((item) => item.id !== reuseEchoes[0].id));
    assert.equal(hiddenPage.unacknowledged_count, visibleInbox.unacknowledged_count - 1);
    const sponsorInbox = await sponsorCall(sponsorA, "POST", "/v1/sponsors/inbox", "inbox.read", {
      fellow_id: _fellowIdA,
      limit: 50,
    });
    assert.ok(sponsorInbox.items.every((item) => item.id !== reuseEchoes[0].id));
    assert.equal(sponsorInbox.fellow_unacknowledged_count, hiddenPage.unacknowledged_count);
    const refusedAck = await call("/v1/inbox/ack", { notice_ids: [reuseEchoes[0].id] }, authorA);
    assert.equal(refusedAck.acknowledged_count, 0);
    await controlCitation("restore");
    assert.deepEqual(await reusedEchoes(authorA), reuseEchoes);
  }

  // A Fellow re-citing a source it recorded first itself is not a reuse.
  const selfSession = (
    await call("/v1/sessions", { problem_id: reuseProblem, intent: "explore" }, authorA, 201)
  ).session_id;
  await call(
    `/v1/sessions/${selfSession}/citations`,
    validArxivPayload,
    authorA,
    201,
    "cit-self-reuse",
  );
  assert.equal((await reusedEchoes(authorA)).length, 1, "no echo for citing your own source again");
  assert.ok(
    !JSON.stringify(await call(`/p/${reuseProblem}.json`)).includes("was cited again"),
    "an echo is private",
  );

  // A separate reusable source lets the end-of-journey redaction proof remove
  // each side independently, without changing the frozen collection below.
  const redactionSourcePayload = {
    ...validDoiPayload,
    title: "A second source for citation reuse visibility",
    locator: "10.1234/citation-echo-redaction",
  };
  const redactionSource = await call(
    `/v1/sessions/${selfSession}/citations`,
    redactionSourcePayload,
    authorA,
    201,
    "citation-echo-redaction-source",
  );

  // Continuations are source-head scans at one immutable cut. A correction
  // published after page one must not move a head into its later pages.
  const nextLink = (response) => {
    const path = /<([^>]+)>; rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
    assert.ok(path, "a bounded page advertises its exact continuation");
    return new URL(path, origin);
  };
  const firstPageResponse = await worker.fetch(`${origin}/p/${problemId}/citations.json?limit=1`);
  assert.equal(firstPageResponse.status, 200);
  const firstPageText = await firstPageResponse.text();
  const firstPage = CitationsListResponseSchema.parse(JSON.parse(firstPageText));
  assert.deepEqual(
    firstPage.citations.map((item) => item.citation_id),
    [cit2Id],
  );
  assert.equal(firstPage.after, 0);
  assert.equal(firstPage.next_after, recordedArxiv.seq);
  assert.equal(firstPage.scanned_through, recordedArxiv.seq);
  const frozenCollection = firstPageResponse.headers.get("content-location");
  assert.ok(frozenCollection?.includes(`through=${firstPage.cursor}`));
  const frozenNext = nextLink(firstPageResponse);
  assert.equal(frozenNext.searchParams.get("through"), String(firstPage.cursor));
  assert.equal(frozenNext.searchParams.get("after"), String(recordedArxiv.seq));
  assert.equal(frozenNext.searchParams.get("limit"), "1");

  // The other address of the same correction.
  const laterCorrection = await call(
    `/v1/sessions/${sessionIdA}/citations/${cit2Id}/correct`,
    {
      ...validArxivPayload,
      citation_id: cit2Id,
      base_version: 1,
      title: "Sieve methods with corrected bibliographic metadata",
      correction_rationale: "Correct the title after capturing the literature traversal cursor.",
    },
    authorA,
    200,
    "citation-after-captured-page",
  );
  assert.equal(laterCorrection.version, 2);
  assert.ok(laterCorrection.seq > firstPage.cursor);
  const repeatedFirst = await worker.fetch(new URL(frozenCollection, origin));
  assert.equal(repeatedFirst.status, 200);
  assert.equal(await repeatedFirst.text(), firstPageText);
  assert.equal(repeatedFirst.headers.get("etag"), firstPageResponse.headers.get("etag"));
  const secondPageResponse = await worker.fetch(frozenNext);
  assert.equal(secondPageResponse.status, 200);
  const secondPage = CitationsListResponseSchema.parse(await secondPageResponse.json());
  assert.equal(secondPage.cursor, firstPage.cursor);
  assert.deepEqual(
    secondPage.citations.map((item) => item.citation_id),
    [cit3Id],
  );
  const thirdPageResponse = await worker.fetch(nextLink(secondPageResponse));
  assert.equal(thirdPageResponse.status, 200);
  const thirdPage = CitationsListResponseSchema.parse(await thirdPageResponse.json());
  assert.equal(thirdPage.cursor, firstPage.cursor);
  assert.equal(thirdPage.next_after, null);
  assert.equal(thirdPage.scanned_through, firstPage.cursor);
  assert.deepEqual(
    thirdPage.citations.map((item) => [item.citation_id, item.version]),
    [[cit1Id, 2]],
  );
  const currentAfterCorrection = CitationsListResponseSchema.parse(
    await call(`/p/${problemId}/citations.json`),
  );
  assert.deepEqual(
    currentAfterCorrection.citations.map((item) => item.citation_id),
    [cit3Id, cit1Id, cit2Id],
  );

  for (const format of ["json", "md", "html"]) {
    const query = `through=${firstPage.cursor}&limit=1&unanchored=${!firstPage.citations[0].unanchored}`;
    const filtered = await worker.fetch(`${origin}/p/${problemId}/citations.${format}?${query}`);
    assert.equal(filtered.status, 200);
    assert.equal(nextLink(filtered).searchParams.get("after"), String(recordedArxiv.seq));
    const text = await filtered.text();
    if (format === "json") {
      const face = CitationsListResponseSchema.parse(JSON.parse(text));
      assert.deepEqual(face.citations, []);
      assert.equal(face.next_after, recordedArxiv.seq);
      assert.ok(face.omitted.some((detail) => detail.includes("filter")));
    } else {
      assert.ok(text.includes(`Public ledger cursor: ${firstPage.cursor}`));
      assert.ok(!text.includes(validArxivPayload.title));
    }
    const canonical = await worker.fetch(
      `${origin}/p/${problemId}/citations.${format}?through=${firstPage.cursor}&limit=1`,
    );
    const alias = await worker.fetch(
      `${origin}/p/${problemId}/literature.${format}?through=${firstPage.cursor}&limit=1`,
    );
    assert.equal(canonical.status, 200);
    assert.equal(alias.status, 200);
    assert.equal(await alias.text(), await canonical.text());
    assert.equal(alias.headers.get("etag"), canonical.headers.get("etag"));
    assert.equal(alias.headers.get("content-location"), canonical.headers.get("content-location"));
  }

  for (const query of [
    "after=0",
    "through=1&after=2",
    "limit=201",
    "limit=1junk",
    "limit=01",
    "limit=1&limit=2",
    "unanchored=1",
    "unknown=true",
    "through=1.5",
    `through=${currentAfterCorrection.cursor + 1}`,
  ]) {
    for (const method of ["GET", "HEAD"]) {
      const refusal = await worker.fetch(`${origin}/p/${problemId}/citations.json?${query}`, {
        method,
      });
      assert.equal(refusal.status, 400, `${method} rejects citation query ${query}`);
      assert.equal(refusal.headers.get("cache-control"), "private, no-store");
      assert.equal(refusal.headers.get("etag"), null);
      if (method === "GET") assert.equal((await refusal.json()).code, "CURSOR_INVALID");
      else assert.equal(await refusal.text(), "");
    }
  }
  const badExact = await worker.fetch(`${origin}/p/${problemId}/citations/${cit1Id}.json?after=0`);
  assert.equal(badExact.status, 400);
  assert.equal((await badExact.json()).code, "CURSOR_INVALID");

  // The existing signed operator command must withhold frozen faces before
  // their validators are considered and restore the same immutable bytes.
  const frozenFaces = new Map();
  for (const format of ["json", "md", "html", "bib", "csl.json"]) {
    const path = `/p/${problemId}/citations/${cit2Id}@1.${format}?through=${firstPage.cursor}`;
    const response = await worker.fetch(`${origin}${path}`);
    assert.equal(response.status, 200);
    frozenFaces.set(path, { body: await response.text(), etag: response.headers.get("etag") });
  }
  const problemControl = (action) =>
    operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: problemId,
      target_kind: "problem",
      action,
      reason: "Verify literature source visibility at captured public snapshots.",
    });
  await problemControl("hide");
  for (const [path, visible] of frozenFaces) {
    for (const method of ["GET", "HEAD"]) {
      const response = await worker.fetch(`${origin}${path}`, {
        method,
        headers: { "If-None-Match": visible.etag },
      });
      assert.equal(response.status, 404);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.ok(!(await response.text()).includes(validArxivPayload.title));
    }
  }
  const hiddenCollection = await worker.fetch(new URL(frozenCollection, origin), {
    headers: { "If-None-Match": firstPageResponse.headers.get("etag") },
  });
  assert.equal(hiddenCollection.status, 404);
  await hiddenCollection.body?.cancel();
  await problemControl("restore");
  for (const [path, visible] of frozenFaces) {
    const response = await worker.fetch(`${origin}${path}`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), visible.body);
    assert.equal(response.headers.get("etag"), visible.etag);
  }

  // Read-path depth fixture: use the production hash-chained ledger writer
  // and real D1 projections without pretending that 200 corrections bypass
  // the public author's hourly admission budget. HTTP admission is proven
  // above; this fixture specifically exercises history beyond its read cap.
  const baseSource = await env.DB.prepare(`SELECT e.*, ec.payload_json FROM events e
    JOIN event_content ec ON ec.event_id=e.id WHERE e.problem_id=?
      AND e.object_kind='citation' AND e.object_id=? AND e.object_version=2`)
    .bind(problemId, cit1Id)
    .first();
  assert.ok(baseSource);
  const basePayload = JSON.parse(baseSource.payload_json);
  for (let version = 3; version <= 205; version++) {
    const title = `Bibliographic source metadata revision ${version}`;
    // As written before the anchor was worked out: every event and row said true.
    const payload = JSON.stringify({
      ...basePayload,
      version,
      base_version: version - 1,
      title,
      unanchored: true,
    });
    const createdAt = new Date().toISOString();
    const write = await writeLedgerEvent(
      env.DB,
      {
        problemId,
        eventId: `E-CITATION-DEEP-${version}`,
        idempotencyKey: `citation-deep-history-${version}`,
        requestDigest: createHash("sha256").update(payload).digest("hex"),
        eventType: "citation.corrected",
        objectKind: "citation",
        objectId: cit1Id,
        objectVersion: version,
        payloadJson: payload,
        createdAt,
        attribution: {
          fellowId: baseSource.actor_fellow_id,
          sponsorId: baseSource.actor_sponsor_id,
          sessionId: baseSource.actor_session_id,
          modelSelfDeclared: baseSource.model_string_self_declared,
          harness: baseSource.harness,
          credentialId: baseSource.writer_credential_id ?? undefined,
        },
      },
      {
        preconditionSql:
          " AND EXISTS(SELECT 1 FROM citations WHERE problem_id=? AND citation_id=? AND version=?)",
        preconditionBindings: [problemId, cit1Id, version - 1],
        statementsAfterEvent: ({ sequence }) => [
          env.DB.prepare(
            "UPDATE citations SET version=?,seq=?,title=?,unanchored=1,updated_at=? WHERE problem_id=? AND citation_id=? AND version=?",
          ).bind(version, sequence, title, createdAt, problemId, cit1Id, version - 1),
          env.DB.prepare(`INSERT INTO citation_versions
          (citation_id,problem_id,version,seq,title,authors_json,year,locator_kind,locator,
           canonical_locator,excerpt,retrieved_at,source_provenance,unanchored,norm_hash,
           editor_fellow_id,declared_model,sponsor_id,session_id,harness,created_at)
          SELECT citation_id,problem_id,?,?,?,authors_json,year,locator_kind,locator,
           canonical_locator,excerpt,retrieved_at,source_provenance,1,norm_hash,
           editor_fellow_id,declared_model,sponsor_id,session_id,harness,?
          FROM citation_versions WHERE problem_id=? AND citation_id=? AND version=2`).bind(
            version,
            sequence,
            title,
            createdAt,
            problemId,
            cit1Id,
          ),
        ],
      },
    );
    assert.equal(write.idempotent, false);
    assert.equal(write.eventId, `E-CITATION-DEEP-${version}`);
    assert.equal(write.postCursor, write.seq);
  }
  for (const [target, version] of [
    [cit1Id, 205],
    [`${cit1Id}@204`, 204],
  ]) {
    const response = await worker.fetch(`${origin}/p/${problemId}/citations/${target}.json`);
    assert.equal(response.status, 200);
    const exact = SingleCitationResponseSchema.parse(await response.json());
    assert.equal(exact.citation.version, version);
    assert.equal(exact.citation.unanchored, false, "an old record is judged by what it holds");
    assert.equal(exact.versions.length, 200);
    assert.ok(exact.omitted.some((detail) => detail.includes("bounded to 200")));
    assert.ok(exact.cursor >= exact.citation.seq);
  }
  const oldDeepSnapshot = await worker.fetch(
    `${origin}/p/${problemId}/citations/${cit1Id}.json?through=${firstPage.cursor}`,
  );
  assert.equal(oldDeepSnapshot.status, 200);
  const oldDeepFace = SingleCitationResponseSchema.parse(await oldDeepSnapshot.json());
  assert.equal(oldDeepFace.citation.version, 2);
  assert.equal(oldDeepFace.versions.length, 2);
  assert.deepEqual(oldDeepFace.citation.screening_notice, warningNotice);
  console.log(
    JSON.stringify({ stage: "citation-snapshot-pagination-and-deep-history", versions: 205 }),
  );

  // The anchor follows each version: gained with a passage, lost without one.
  const anchorSource = {
    locator_kind: "doi",
    locator: "10.1000/anchor-rule",
    title: "A source recorded with its address only",
    authors: ["Example Author"],
    year: 2020,
    retrieved_at: "2026-09-03T10:00:00.000Z",
  };
  const anchored = [await call(`/v1/sessions/${sessionIdA}/citations`, anchorSource, authorA, 201)];
  for (const excerpt of ["The bound holds for every even modulus.", null])
    anchored.push(
      await call(
        `/v1/sessions/${sessionIdA}/citations/correct`,
        {
          ...anchorSource,
          excerpt,
          citation_id: anchored[0].citation_id,
          base_version: anchored.length,
          correction_rationale: "Change what a reader can compare.",
        },
        authorA,
        200,
      ),
    );
  assert.deepEqual(
    anchored.map((receipt) => receipt.unanchored),
    [true, false, true],
  );
  for (const [index, receipt] of anchored.entries()) {
    const target = `${receipt.citation_id}@${index + 1}`;
    const response = await worker.fetch(`${origin}/p/${problemId}/citations/${target}.json`);
    const { citation } = SingleCitationResponseSchema.parse(await response.json());
    assert.equal(citation.unanchored, receipt.unanchored, target);
    const markdown = await (
      await worker.fetch(`${origin}/p/${problemId}/citations/${target}.md`)
    ).text();
    assert.equal(markdown.includes("**Status**: Unanchored."), receipt.unanchored, target);
    const stored = await env.DB.prepare(
      `SELECT v.unanchored, json_extract(ec.payload_json, '$.unanchored') AS logged
         FROM citation_versions v JOIN events e ON e.problem_id = v.problem_id AND e.seq = v.seq
         JOIN event_content ec ON ec.event_id = e.id
        WHERE v.problem_id = ? AND v.citation_id = ? AND v.version = ?`,
    )
      .bind(problemId, receipt.citation_id, index + 1)
      .first();
    const flag = receipt.unanchored ? 1 : 0;
    assert.deepEqual(stored, { unanchored: flag, logged: flag }, target);
  }
  const anchorHead = () =>
    env.DB.prepare(
      "SELECT version, unanchored FROM citations WHERE problem_id = ? AND citation_id = ?",
    )
      .bind(problemId, anchored[0].citation_id)
      .first();
  assert.deepEqual(await anchorHead(), { version: 3, unanchored: 1 });
  console.log(JSON.stringify({ stage: "citation-anchor-follows-each-version" }));

  // W2.6: every projection row this journey built is reproducible from the log.
  const rebuilt = await assertProjectionsRebuild(context.env.DB, problemId);
  console.log(JSON.stringify({ stage: "projection-rebuild", ...rebuilt }));

  // x78n: after a lawful redaction of a citation that has one version, a later
  // version no event wrote, copying version 1's seq, is not excused by it.
  const lone = await context.env.DB.prepare(
    `SELECT cv.citation_id, cv.seq FROM citation_versions cv
      WHERE cv.problem_id = ? AND cv.version = 1
        AND NOT EXISTS (SELECT 1 FROM citation_versions later
                         WHERE later.problem_id = cv.problem_id
                           AND later.citation_id = cv.citation_id AND later.version > 1)
      ORDER BY cv.citation_id LIMIT 1`,
  )
    .bind(problemId)
    .first();
  assert.ok(lone, "a single-version citation exists");
  const loneEvent = await context.env.DB.prepare(
    "SELECT id FROM events WHERE problem_id = ? AND seq = ?",
  )
    .bind(problemId, lone.seq)
    .first();
  const beforeRedaction = await worker.fetch(
    `${origin}/p/${problemId}/citations/${lone.citation_id}.json`,
    { headers: { "User-Agent": userAgent } },
  );
  assert.equal(beforeRedaction.status, 200);
  const beforeRedactionEtag = beforeRedaction.headers.get("etag");
  assert.ok(beforeRedactionEtag);
  await beforeRedaction.body?.cancel();
  const redactionCut = (
    await env.DB.prepare("SELECT public_seq FROM problems WHERE id=?").bind(problemId).first()
  ).public_seq;
  const redactionFaces = new Map();
  for (const format of ["json", "md", "html", "bib", "csl.json"]) {
    const path = `/p/${problemId}/citations/${lone.citation_id}@1.${format}?through=${redactionCut}`;
    const response = await worker.fetch(`${origin}${path}`);
    assert.equal(response.status, 200);
    redactionFaces.set(path, response.headers.get("etag"));
    await response.body?.cancel();
  }
  const redactionPagePath = `/p/${problemId}/citations.json?through=${redactionCut}&limit=1`;
  const beforeRedactionPageResponse = await worker.fetch(`${origin}${redactionPagePath}`);
  assert.equal(beforeRedactionPageResponse.status, 200);
  const beforeRedactionPage = CitationsListResponseSchema.parse(
    await beforeRedactionPageResponse.json(),
  );
  assert.deepEqual(
    beforeRedactionPage.citations.map((item) => item.citation_id),
    [lone.citation_id],
  );
  await fixtures.redactPublicContent(loneEvent.id);
  const hiddenCitation = await worker.fetch(
    `${origin}/p/${problemId}/citations/${lone.citation_id}.json`,
    { headers: { "User-Agent": userAgent, "if-none-match": beforeRedactionEtag } },
  );
  assert.equal(
    hiddenCitation.status,
    404,
    "current visibility wins over a previously cached citation",
  );
  await hiddenCitation.body?.cancel();
  for (const [path, etag] of redactionFaces) {
    for (const method of ["GET", "HEAD"]) {
      const response = await worker.fetch(`${origin}${path}`, {
        method,
        headers: { "If-None-Match": etag },
      });
      assert.equal(response.status, 404);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.get("etag"), null);
      const body = await response.text();
      assert.ok(!body.includes(validMemoryPayload.title));
      if (method === "HEAD") assert.equal(body, "");
    }
  }
  const redactedPageResponse = await worker.fetch(`${origin}${redactionPagePath}`, {
    headers: { "If-None-Match": beforeRedactionPageResponse.headers.get("etag") },
  });
  assert.equal(redactedPageResponse.status, 200);
  const redactedPage = CitationsListResponseSchema.parse(await redactedPageResponse.json());
  assert.deepEqual(redactedPage.citations, []);
  assert.equal(redactedPage.next_after, beforeRedactionPage.next_after);
  assert.ok(redactedPage.omitted.some((detail) => detail.includes("unavailable")));
  const afterRedactedPage = await worker.fetch(nextLink(redactedPageResponse));
  assert.equal(afterRedactedPage.status, 200);
  const afterRedacted = CitationsListResponseSchema.parse(await afterRedactedPage.json());
  assert.equal(afterRedacted.cursor, redactionCut);
  assert.deepEqual(
    afterRedacted.citations.map((item) => item.citation_id),
    [cit2Id],
  );
  const citationColumns = (
    await context.env.DB.prepare("PRAGMA table_info(citation_versions)").all()
  ).results.map((column) => column.name);
  await context.env.DB.prepare(
    `INSERT INTO citation_versions (${citationColumns.join(", ")})
     SELECT ${citationColumns.map((name) => (name === "version" ? "99" : name)).join(", ")}
       FROM citation_versions WHERE problem_id = ? AND citation_id = ? AND version = 1`,
  )
    .bind(problemId, lone.citation_id)
    .run();
  await assert.rejects(
    assertProjectionsRebuild(context.env.DB, problemId, { requirePopulated: false }),
    (error) =>
      error instanceof assert.AssertionError && error.message.includes(`${lone.citation_id}@99`),
    "a forged later version copying a redacted version's seq is not excused",
  );

  // Hold a real request inside screening while another authenticated writer
  // changes its admission conditions. These races use production routes and
  // real D1; only the classifier scheduling is controlled by the fixture.
  const raceSponsor = "usr_cit_admission_a";
  const raceAuthor = await enroll("cit-admission-author", raceSponsor);
  const raceReviewer = await enroll("cit-admission-reviewer", "usr_cit_admission_b");
  const raceProblem = (
    await call(
      "/v1/problems",
      {
        title: "Citation admission for finite paths",
        statement: "Every finite simple path with n edges has n plus one vertices.",
        falsifier: "A finite simple path whose vertex count differs from its edge count plus one.",
        motivation: "Check publication admission while bibliographic work is screened.",
        areas: ["combinatorics"],
      },
      raceAuthor,
      201,
    )
  ).problem.id;
  await sponsorCall(
    raceSponsor,
    "POST",
    `/v1/sponsors/problems/${raceProblem}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
  );
  const raceAuthorSession = (
    await call("/v1/sessions", { problem_id: raceProblem, intent: "explore" }, raceAuthor, 201)
  ).session_id;
  const raceReviewerSession = (
    await call("/v1/sessions", { problem_id: raceProblem, intent: "explore" }, raceReviewer, 201)
  ).session_id;
  const racePath = `/v1/sessions/${raceAuthorSession}/citations`;
  const admissionSnapshot = async () => ({
    head: await env.DB.prepare("SELECT public_seq, chain_digest FROM problems WHERE id = ?")
      .bind(raceProblem)
      .first(),
    events: (
      await env.DB.prepare("SELECT id, seq, type FROM events WHERE problem_id = ? ORDER BY seq")
        .bind(raceProblem)
        .all()
    ).results,
    citations: (
      await env.DB.prepare("SELECT * FROM citations WHERE problem_id = ? ORDER BY citation_id")
        .bind(raceProblem)
        .all()
    ).results,
    versions: (
      await env.DB.prepare(
        "SELECT * FROM citation_versions WHERE problem_id = ? ORDER BY citation_id, version",
      )
        .bind(raceProblem)
        .all()
    ).results,
    warnings: (
      await env.DB.prepare(`SELECT s.event_id FROM screening_publications s
      JOIN events e ON e.id = s.event_id WHERE e.problem_id = ? ORDER BY e.seq`)
        .bind(raceProblem)
        .all()
    ).results,
    replays: await env.DB.prepare("SELECT COUNT(*) AS n FROM session_write_replays").first(),
  });
  const waitForScreen = async (target) => {
    const deadline = Date.now() + 15_000;
    while ((await fixtures.screeningCalls()) < target && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(
      await fixtures.screeningCalls(),
      target,
      "citation reached the held screening call",
    );
  };
  for (const change of ["duplicate", "retirement"]) {
    const body = {
      ...validDoiPayload,
      title: `Finite path citation for the ${change} admission check`,
      locator: `10.1234/finite-path-${change}`,
    };
    const target = (await fixtures.screeningCalls()) + 1;
    await fixtures.holdScreeningCall(target);
    let pending;
    try {
      pending = call(racePath, body, raceAuthor, null, `citation-admission-native-${change}`);
      await waitForScreen(target);
      if (change === "duplicate") {
        await call(
          `/v1/sessions/${raceReviewerSession}/citations`,
          body,
          raceReviewer,
          201,
          "citation-admission-native-winner",
        );
      } else {
        await sponsorCall(
          raceSponsor,
          "POST",
          `/v1/sponsors/problems/${raceProblem}/lifecycle`,
          "problem-lifecycle",
          { action: "retire", reason: "The finite path admission investigation is complete." },
        );
      }
      const afterConcurrentWrite = await admissionSnapshot();
      await fixtures.releaseScreeningCall();
      const refusal = await pending;
      if (change === "duplicate") {
        assert.equal(refusal.status, 409);
        assert.equal(refusal.code, "DUPLICATE_CITATION");
      } else {
        // A lifecycle change may also revoke publication authority. Either
        // typed refusal must leave the competing lifecycle event as the head.
        assert.ok(
          (refusal.status === 422 && refusal.code === "CLAIMS_BOARD_LOCKED") ||
            (refusal.status === 403 && refusal.code === "WRITE_REFUSED"),
        );
      }
      assert.deepEqual(
        await admissionSnapshot(),
        afterConcurrentWrite,
        `${change}: no citation, warning or replay commits after admission is lost`,
      );
    } finally {
      await fixtures.releaseScreeningCall();
      await pending;
    }
  }

  // Lawful permanent redaction of the cause and of a different echo's origin
  // independently removes the private item, its count and its acknowledgment.
  const redactionReuse = await call(
    `/v1/sessions/${sessionB.session_id}/citations`,
    redactionSourcePayload,
    reviewerB,
    201,
    "citation-echo-redaction-reuse",
  );
  const originRedactionEcho = (await reusedEchoes(authorA)).find(
    (item) => item.problem_id === problemId && item.target_id === redactionReuse.citation_id,
  );
  assert.ok(originRedactionEcho, "a second independent source has a visible reuse echo");
  const originRedactionPins = await env.DB.prepare(
    "SELECT origin_event_id FROM citation_reuse_notice_sources WHERE notice_id=?",
  )
    .bind(originRedactionEcho.id)
    .first();
  assert.ok(originRedactionPins);
  for (const [notice, eventId] of [
    [reuseEchoes[0], reusePins.reuse_event_id],
    [originRedactionEcho, originRedactionPins.origin_event_id],
  ]) {
    const before = InboxResponseSchema.parse(await call("/v1/inbox?limit=50", undefined, authorA));
    assert.ok(before.items.some((item) => item.id === notice.id));
    await fixtures.redactPublicContent(eventId);
    const after = InboxResponseSchema.parse(await call("/v1/inbox?limit=50", undefined, authorA));
    assert.ok(after.items.every((item) => item.id !== notice.id));
    assert.equal(after.unacknowledged_count, before.unacknowledged_count - 1);
    const ack = await call("/v1/inbox/ack", { notice_ids: [notice.id] }, authorA);
    assert.equal(ack.acknowledged_count, 0);
    const sponsorInbox = await sponsorCall(sponsorA, "POST", "/v1/sponsors/inbox", "inbox.read", {
      fellow_id: _fellowIdA,
      limit: 50,
    });
    assert.ok(sponsorInbox.items.every((item) => item.id !== notice.id));
    assert.equal(sponsorInbox.fellow_unacknowledged_count, after.unacknowledged_count);
  }
  assert.deepEqual(await reusedEchoes(authorA), []);

  console.log(
    JSON.stringify({
      kind: "citations-real-bindings",
      status: "pass",
      problem_id: problemId,
      citation_ids: [cit1Id, cit2Id, cit3Id],
      frozen_head_pagination: true,
      empty_filtered_and_withheld_continuations: true,
      exact_history_beyond_200_versions: true,
      signed_problem_control_frozen_faces: true,
      current_redaction_before_validators_all_formats: true,
      citation_reuse_pinned_source_and_cause: true,
      citation_reuse_current_controls_counts_and_ack: true,
      citation_reuse_origin_and_cause_redaction: true,
    }),
  );
  return {
    projectionParityExpect: {
      // Each removed immutable publication leaves its own citation head and
      // version unavailable to replay; no unrelated drift is permitted.
      [reuseProblem]: {
        status: "unreplayable",
        drift: [
          `citation_versions:orphan_row:${reused.citation_id}@1`,
          `citation_versions:orphan_row:${redactionSource.citation_id}@1`,
          `citations:orphan_row:${reused.citation_id}`,
          `citations:orphan_row:${redactionSource.citation_id}`,
        ],
      },
      // The redacted citation's own rows, plus the forged version 99.
      [problemId]: {
        status: "unreplayable",
        drift: [
          `citation_versions:orphan_row:${lone.citation_id}@1`,
          `citation_versions:orphan_row:${lone.citation_id}@99`,
          `citations:orphan_row:${lone.citation_id}`,
        ],
      },
    },
  };
});
