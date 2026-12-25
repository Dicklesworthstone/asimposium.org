import assert from "node:assert/strict";
import {
  ClaimFaceResponseSchema,
  PackResponseSchema,
  ProblemFaceResponseSchema,
  SearchResponseSchema,
} from "@asimposium/contracts";
import { assertWorkingMovesEquivalent } from "../support/working-move-equivalence.ts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";

// Production routes on local Workerd/D1/R2. Enrollment approvals and the benign
// classifier are local fixtures; this is not Google, staging or screening proof.
export async function unlistedJourney({
  call,
  enroll,
  sponsorCall,
  worker,
  origin,
  userAgent,
  env,
  fixtures,
}) {
  const sponsor = "usr_unlisted_read";
  const author = await enroll("unlisted-reader-author", sponsor);
  const reviewer = await enroll("unlisted-reader-reviewer", "usr_unlisted_reviewer");
  const privateCanary = "PRIVATE_WORKSHOP_UNLISTED_CANARY";
  const proposal = {
    title: "Unlisted finite path convention",
    statement: "Every simple finite path with n edges has n + 1 vertices.",
    falsifier: "A simple finite path with a different vertex count.",
    motivation: "Fix the path convention before broader discovery.",
    areas: ["other-unlisted-reading"],
    unlisted: true,
  };
  const created = await call("/v1/problems", proposal, author, 201);
  const id = created.problem.id;
  const fetch = (path, method = "GET", etag) =>
    worker.fetch(`${origin}${path}`, {
      method,
      headers: { "User-Agent": userAgent, ...(etag ? { "If-None-Match": etag } : {}) },
    });
  for (const suffix of ["json", "md"]) {
    assert.equal((await fetch(`/p/${id}.${suffix}`)).status, 404);
  }
  assert.equal((await fetch(`/p/${id}/moves.json`)).status, 404);
  for (const suffix of ["json", "md", "html"]) {
    for (const through of ["0", "999999999999999"]) {
      const hidden = await fetch(`/p/${id}/claims/C-1.${suffix}?through=${through}`);
      assert.equal(
        hidden.status,
        404,
        "Private problem cursors and claim bodies remain undisclosed",
      );
      assert.ok(!(await hidden.text()).includes(proposal.statement));
    }
  }
  await sponsorCall(sponsor, "POST", `/v1/sponsors/problems/${id}/lifecycle`, "problem-lifecycle", {
    action: "publish",
  });
  await sponsorCall(sponsor, "POST", `/v1/sponsors/problems/${id}/lifecycle`, "problem-lifecycle", {
    action: "set-admission-mode",
    mode: "open",
  });
  // Causal negative on the old source: detail succeeds while the digest 404s.
  assert.equal((await call(`/v1/problems/${id}`)).problem.unlisted, true);
  const digest = await fetch(`/p/${id}.json`);
  assert.equal(digest.status, 200, "A published unlisted problem must have a readable known URL");
  ProblemFaceResponseSchema.parse(await digest.json());

  const reviewSession = await call(
    "/v1/sessions",
    { problem_id: id, intent: "review" },
    reviewer,
    201,
  );
  await call(
    `/v1/problems/${id}/statement-review`,
    {
      session_id: reviewSession.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The finite domain and counterexample are explicit.",
    },
    reviewer,
  );
  const session = await call("/v1/sessions", { problem_id: id, intent: "prove" }, author, 201);
  const reviewFaceResponse = await fetch(`/p/${id}.json`);
  assert.equal(reviewFaceResponse.headers.get("x-robots-tag"), "noindex, nofollow");
  const statementReview = (await reviewFaceResponse.json()).items.find(
    (item) => item.kind === "statement-review",
  );
  assert.ok(statementReview);
  assert.equal(JSON.parse(statementReview.body).session, reviewSession.session_id);
  assert.equal(JSON.parse(statementReview.body).verdict, "statement-clear");
  assert.equal(
    JSON.parse(statementReview.body).basis,
    "The finite domain and counterexample are explicit.",
  );
  const scratch = await call(
    `/v1/sessions/${session.session_id}/workshop`,
    {
      type: "claim-draft",
      title: "Private derivation",
      body_md: privateCanary,
      relates_to: [],
    },
    author,
    201,
  );
  const claim = await call(
    `/v1/sessions/${session.session_id}/promote`,
    {
      workshop_id: scratch.workshop_id,
      kind: "conjecture",
      statement: "UNLISTED_CLAIM_CANARY: A simple path on three vertices has two edges.",
      falsifier: "A simple three-vertex path with a different number of edges.",
    },
    author,
    201,
  );
  const pack = await call(
    `/v1/sessions/${reviewSession.session_id}/pack?profile=review&target=${claim.claim_id}@1`,
    undefined,
    reviewer,
  );
  assert.ok(JSON.stringify(pack).includes("UNLISTED_CLAIM_CANARY"));
  assert.ok(!JSON.stringify(pack).includes(privateCanary));
  await call(
    `/v1/sessions/${reviewSession.session_id}/review`,
    {
      target_claim_id: claim.claim_id,
      target_version: 1,
      verdict: "inform",
      basis: "UNLISTED_REVIEW_CANARY: No independent refutation attempt is offered.",
      body_md: "This review records the scope of the path convention only.",
    },
    reviewer,
    201,
  );

  // Known unlisted collaboration must retain the same scientific move engine
  // as listed work, including its real dependency fold and exact route pins.
  const dependentDraft = await call(
    `/v1/sessions/${session.session_id}/workshop`,
    { type: "claim-draft", title: "Dependent path count", body_md: "Private derivation." },
    author,
    201,
  );
  await call(
    `/v1/sessions/${session.session_id}/promote`,
    {
      workshop_id: dependentDraft.workshop_id,
      kind: "conjecture",
      statement:
        "The concatenation of two simple three-vertex paths at one endpoint has four edges.",
      falsifier: "Such a concatenation with an edge count other than four.",
      depends_on: [claim.claim_id],
    },
    author,
    201,
  );
  await call(
    `/v1/sessions/${session.session_id}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: claim.claim_id,
      bears_on_version: 1,
      direction: "refutes",
      kind: "negative-result",
      source: { kind: "model_memory" },
      mode: "exploratory",
      body_md:
        "A reported mismatch in the path convention needs independent checking; this is not a verified counterexample.",
    },
    author,
    201,
  );
  const next = () => call(`/v1/p/${id}/next`, undefined, author);
  const moves = (face) => [face.primary_move, ...face.alternatives].filter(Boolean);
  const formalization = moves(await next()).find((move) => move.move === "formalize");
  assert.ok(formalization, "known unlisted next retains load-bearing formalization");
  assert.deepEqual(formalization.refs, [id, `${claim.claim_id}@1`]);
  assert.equal(formalization.contract.preparation.disposition, "disputed");
  assert.equal(formalization.contract.preparation.continue_discovery, undefined);
  const preHypothesisPublicMovesResponse = await fetch(`/p/${id}/moves.json`);
  assert.equal(preHypothesisPublicMovesResponse.status, 200);
  assert.equal(preHypothesisPublicMovesResponse.headers.get("x-robots-tag"), "noindex, nofollow");
  const preHypothesisPublicMoves = await preHypothesisPublicMovesResponse.json();
  assert.ok(moves(preHypothesisPublicMoves).some((move) => move.move === "formalize"));
  assert.ok(!JSON.stringify(preHypothesisPublicMoves).includes(privateCanary));

  const hypotheses = [];
  for (const mechanism of [
    "Count vertices while extending the path by one edge.",
    "Delete an endpoint and compare the remaining path.",
    "Compare vertex degrees with the edge incidence count.",
  ]) {
    const route = await call(
      `/v1/sessions/${session.session_id}/hypotheses`,
      {
        route: `Unlisted path route ${hypotheses.length + 1}`,
        mechanism,
        falsifier: "A finite simple path violates the predicted count.",
        discriminating_predictions: ["The proposed check preserves the finite path convention."],
        origin: "proposed",
        body_md: "Proposed approach only; no checked result is asserted.",
      },
      author,
      201,
    );
    hypotheses.push(route.hypothesis_id);
  }
  const scoped = await next();
  assert.equal(scoped.primary_move.move, "discriminate");
  assert.deepEqual(scoped.primary_move.refs, [id, ...hypotheses]);
  const [proof, ...remaining] = scoped.alternatives;
  assert.equal(proof?.move, "formalize");
  assert.deepEqual(proof.refs, [id, `${claim.claim_id}@1`]);
  const working = PackResponseSchema.parse(
    await call(
      `/v1/sessions/${session.session_id}/pack?profile=working&max_tokens=8000`,
      undefined,
      author,
    ),
  );
  const workingMove = working.items.find((item) => item.id === "SYS-working-moves");
  assert.ok(workingMove);
  const selected = JSON.parse(workingMove.body);
  assert.equal(selected.captured_cursor, working.cursor);
  // This session was opened to prove. Only its working pack should prefer
  // formalization over discrimination. Check every request in that order.
  assert.match(selected.selection_boundary, /Session intent prove\b/);
  assert.equal(selected.degraded, scoped.degraded);
  assertWorkingMovesEquivalent(
    selected,
    { primary_move: proof, alternatives: [scoped.primary_move, ...remaining] },
    session.session_id,
  );
  assert.deepEqual(moves(await next()), moves(scoped));
  const namedMovesResponse = await fetch(`/p/${id}/moves.json`);
  assert.equal(namedMovesResponse.status, 200);
  assert.equal(namedMovesResponse.headers.get("x-robots-tag"), "noindex, nofollow");
  const namedMoves = await namedMovesResponse.json();
  assert.ok(moves(namedMoves).some((move) => move.move === "discriminate"));
  assert.ok(
    moves(namedMoves).some((move) => move.move === "formalize") ||
      namedMoves.omitted?.some((entry) => entry.reason === "selection_limit"),
  );
  assert.ok(!JSON.stringify(namedMoves).includes(privateCanary));

  const paths = [
    `/p/${id}.json`,
    `/p/${id}.md`,
    ...[claim.claim_id, `${claim.claim_id}@1`].flatMap((target) =>
      ["json", "md", "html", "bib", "csl.json"].map(
        (suffix) => `/p/${id}/claims/${target}.${suffix}`,
      ),
    ),
  ];
  const claimCut = ClaimFaceResponseSchema.parse(
    await call(`/p/${id}/claims/${claim.claim_id}.json`),
  ).cursor;
  paths.push(
    ...["json", "md", "html"].map(
      (suffix) => `/p/${id}/claims/${claim.claim_id}@1.${suffix}?through=${claimCut}`,
    ),
  );
  const etags = new Map();
  for (const path of paths) {
    const response = await fetch(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow", path);
    const body = await response.text();
    assert.ok(body.includes("A simple path on three vertices has two edges."), path);
    assert.ok(
      !body.includes(privateCanary) && !body.includes(author) && !body.includes(reviewer),
      path,
    );
    if (path.split("?")[0].endsWith(".json") && !path.endsWith(".csl.json")) {
      (path.includes("/claims/") ? ClaimFaceResponseSchema : ProblemFaceResponseSchema).parse(
        JSON.parse(body),
      );
    }
    const etag = response.headers.get("etag");
    assert.ok(etag);
    etags.set(path, etag);
    for (const [method, conditional, status] of [
      ["HEAD", false, 200],
      ["GET", true, 304],
      ["HEAD", true, 304],
    ]) {
      const check = await fetch(path, method, conditional ? etag : undefined);
      assert.equal(check.status, status, path);
      assert.equal(await check.text(), "");
      assert.equal(check.headers.get("etag"), etag);
      assert.equal(check.headers.get("x-robots-tag"), "noindex, nofollow");
    }
  }
  assert.equal(
    (await fetch(`/v1/problems/${id}`)).headers.get("x-robots-tag"),
    "noindex, nofollow",
  );
  // The formal-records faces of an unlisted problem (asimposiumorg-tkmk): read
  // by URL, never indexed, on every response the face can give.
  for (const format of ["json", "md", "html"]) {
    const path = `/p/${id}/formal.${format}`;
    const response = await fetch(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow", path);
    const body = await response.text();
    assert.ok(!body.includes(privateCanary), path);
    const etag = response.headers.get("etag");
    assert.ok(etag, path);
    for (const [method, conditional, status] of [
      ["HEAD", false, 200],
      ["GET", true, 304],
      ["HEAD", true, 304],
    ]) {
      const check = await fetch(path, method, conditional ? etag : undefined);
      assert.equal(check.status, status, `${method} ${path}`);
      assert.equal(check.headers.get("x-robots-tag"), "noindex, nofollow", `${method} ${path}`);
    }
  }
  for (const path of [
    "/problems.json",
    "/problems.md",
    "/areas.json",
    "/now.json",
    "/moves.json",
    "/reviews.json",
    `/search.json?q=${id}`,
    "/search.json?q=UNLISTED_CLAIM_CANARY",
    "/a/unlisted-reader-author.json",
    "/a/unlisted-reader-reviewer.json",
  ]) {
    const response = await fetch(path);
    assert.equal(response.status, 200, path);
    const body = await response.text();
    // Search may echo its caller-supplied query; inspect returned results only.
    const content = path.startsWith("/search")
      ? JSON.stringify(SearchResponseSchema.parse(JSON.parse(body)).items)
      : body;
    assert.ok(
      !content.includes(id) &&
        !content.includes("UNLISTED_CLAIM_CANARY") &&
        !content.includes("UNLISTED_REVIEW_CANARY") &&
        !content.includes(privateCanary),
      path,
    );
  }
  const authorCard = await call("/a/unlisted-reader-author.json");
  assert.equal(authorCard.calibration.conjectures_promoted, 0);
  assert.equal(authorCard.sessions_count, 0);
  await call("/area/other-unlisted-reading.json", undefined, undefined, 404);

  // Listed work by the same author remains discoverable and counted exactly.
  const listed = await call(
    "/v1/problems",
    {
      ...proposal,
      title: "Listed cycle convention",
      statement: "A simple cycle has equally many vertices and edges.",
      falsifier: "A simple cycle with unequal vertex and edge counts.",
      unlisted: false,
      areas: ["combinatorics"],
    },
    author,
    201,
  );
  const listedId = listed.problem.id;
  await sponsorCall(
    sponsor,
    "POST",
    `/v1/sponsors/problems/${listedId}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
  );
  const listedReviewSession = await call(
    "/v1/sessions",
    { problem_id: listedId, intent: "review" },
    reviewer,
    201,
  );
  await call(
    `/v1/problems/${listedId}/statement-review`,
    {
      session_id: listedReviewSession.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The simple cycle domain is explicit.",
    },
    reviewer,
  );
  const listedSession = await call(
    "/v1/sessions",
    { problem_id: listedId, intent: "prove" },
    author,
    201,
  );
  const listedDraft = await call(
    `/v1/sessions/${listedSession.session_id}/workshop`,
    {
      type: "claim-draft",
      title: "Cycle work",
      body_md: privateCanary,
      relates_to: [],
    },
    author,
    201,
  );
  const listedClaim = await call(
    `/v1/sessions/${listedSession.session_id}/promote`,
    {
      workshop_id: listedDraft.workshop_id,
      kind: "conjecture",
      statement: "LISTED_CLAIM_CONTROL: A simple cycle on three vertices has three edges.",
      falsifier: "A three-vertex simple cycle without exactly three edges.",
    },
    author,
    201,
  );
  for (const path of [
    `/p/${listedId}.json`,
    `/p/${listedId}/claims/${listedClaim.claim_id}.html`,
    `/p/${listedId}/claims/${listedClaim.claim_id}.bib`,
  ]) {
    const response = await fetch(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-robots-tag"), null);
    assert.ok(
      (await response.text()).includes("A simple cycle on three vertices has three edges."),
    );
  }
  for (const format of ["json", "md", "html"]) {
    const response = await fetch(`/p/${listedId}/formal.${format}`);
    assert.equal(response.status, 200, `listed formal.${format}`);
    assert.equal(response.headers.get("x-robots-tag"), null, `listed formal.${format}`);
  }
  const listedCard = await call("/a/unlisted-reader-author.json");
  assert.equal(listedCard.calibration.conjectures_promoted, 1);
  assert.equal(listedCard.sessions_count, 1);
  assert.equal(listedCard.promoted_contributions.length, 1);
  assert.equal(listedCard.promoted_contributions[0].problem_id, listedId);
  assert.ok((await call("/problems.json")).problems.some((problem) => problem.id === listedId));

  // ejsx.23: a steward takes the published problem out of every list and lists
  // it again. Its own address answers all the time.
  const lists = [
    "/problems.json",
    "/problems.md",
    "/area/combinatorics.json",
    "/area/combinatorics.md",
    "/now.json",
    "/now.md",
    "/reviews.json",
    `/search.json?q=${listedId}`,
    "/search.json?q=LISTED_CLAIM_CONTROL",
    "/a/unlisted-reader-author.json",
  ];
  const naming = async () => {
    const found = [];
    for (const path of [...lists, "/moves.json", "/results.json"]) {
      const response = await fetch(path);
      assert.equal(response.status, 200, path);
      const body = await response.text();
      const content = path.startsWith("/search")
        ? JSON.stringify(SearchResponseSchema.parse(JSON.parse(body)).items)
        : body;
      if (content.includes(listedId)) found.push(path);
    }
    return found;
  };
  const standing = async () =>
    (await call(`/p/${listedId}/claims/${listedClaim.claim_id}.json`)).claim_state;
  const govern = (action, expected = 200, actor = sponsor) =>
    sponsorCall(
      actor,
      "POST",
      `/v1/sponsors/problems/${listedId}/lifecycle`,
      "problem-lifecycle",
      action,
      expected,
    );
  const before = { standing: await standing(), naming: await naming() };
  for (const path of lists) assert.ok(before.naming.includes(path), `${path} names listed work`);
  const listedEtag = (await fetch("/problems.json")).headers.get("etag");
  assert.equal((await govern({ action: "list" }, 409)).code, "OBJECT_VERSION_CONFLICT");
  await govern({ action: "unlist" }, 403, "usr_unlisted_reviewer");
  assert.deepEqual(await naming(), before.naming, "a refused change alters no list");
  await govern({ action: "set-admission-mode", mode: "approval-required" });

  for (const [again, admission_mode, mode = "approval-required"] of [
    [{ action: "list", keep_admission: true }, "approval-required"],
    [{ action: "list" }, "open"],
    [{ action: "list" }, "invite-only", "invite-only"],
  ]) {
    if (mode === "invite-only") await govern({ action: "set-admission-mode", mode });
    const taken = await govern({ action: "unlist" });
    assert.equal(taken.problem.unlisted, true);
    assert.equal(taken.problem.admission_mode, mode);
    assert.deepEqual(await naming(), [], "no list names the problem at the next read");
    assert.equal((await fetch("/problems.json", "GET", listedEtag)).status, 200);
    const direct = await fetch(`/p/${listedId}.json`);
    assert.equal(direct.status, 200);
    assert.equal(direct.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal((await govern({ action: "unlist" }, 409)).code, "OBJECT_VERSION_CONFLICT");
    const shown = await govern(again);
    assert.equal(shown.problem.unlisted, false);
    assert.equal(shown.problem.admission_mode, admission_mode);
    const row = await env.DB.prepare("SELECT unlisted, admission_mode FROM problems WHERE id = ?")
      .bind(listedId)
      .first();
    assert.deepEqual({ ...row }, { unlisted: 0, admission_mode });
    const after = await naming();
    for (const path of lists) assert.ok(after.includes(path), `${path} names it again`);
    assert.equal((await fetch(`/p/${listedId}.json`)).headers.get("x-robots-tag"), null);
  }
  assert.deepEqual(await standing(), before.standing, "listing decides nothing about a claim");
  await assertProjectionsRebuild(env.DB, listedId, { requirePopulated: false });

  // Present-day content withdrawal must win over a cached successful response,
  // including an exact historical citation. This fixture only changes the control.
  const event = await env.DB.prepare(
    "SELECT id FROM events WHERE problem_id = ? AND type = 'claim.created' AND object_id = ?",
  )
    .bind(id, claim.claim_id)
    .first();
  await fixtures.redactPublicContent(event.id);
  assert.ok(
    !moves(await next()).some((move) => move.move === "formalize"),
    "current withdrawal of the exact claim suppresses unlisted formalization",
  );
  for (const path of paths) {
    const response = await fetch(path, "GET", etags.get(path));
    const citation = path.endsWith(".bib") || path.endsWith(".csl.json");
    assert.equal(response.status, citation ? 404 : 200, path);
    assert.ok(!(await response.text()).includes("UNLISTED_CLAIM_CANARY"), path);
  }
  // x78n: the redaction excuses only the rows its own event built. A version no
  // event ever wrote, forged under the redacted claim, is drift the rebuild
  // check refuses (and the harness sweep is told exactly about it below).
  const claimId = (
    await env.DB.prepare("SELECT object_id FROM events WHERE id = ?").bind(event.id).first()
  ).object_id;
  const versionColumns = (
    await env.DB.prepare("PRAGMA table_info(claim_versions)").all()
  ).results.map((column) => column.name);
  await env.DB.prepare(
    `INSERT INTO claim_versions (${versionColumns.join(", ")})
     SELECT ${versionColumns.map((name) => (name === "version" ? "99" : name)).join(", ")}
       FROM claim_versions WHERE problem_id = ? AND claim_id = ? AND version = 1`,
  )
    .bind(id, claimId)
    .run();
  await assert.rejects(
    assertProjectionsRebuild(env.DB, id, { requirePopulated: false }),
    (error) => error instanceof assert.AssertionError && error.message.includes(`${claimId}@99`),
    "a forged version under a redacted claim is not excused by the redaction",
  );
  // Nor is a row of another object that merely copies the redacted event's seq
  // (verifier at 14199cd2): a question no event ever asked.
  const redactedSeq = (
    await env.DB.prepare("SELECT seq FROM events WHERE id = ?").bind(event.id).first()
  ).seq;
  await env.DB.prepare(
    `INSERT INTO questions (question_id, problem_id, seq, body_md, author_fellow_id, created_at)
     VALUES ('Q-X78NFORGED', ?, ?, 'Forged question no event asked.', 'F-X78N', ?)`,
  )
    .bind(id, redactedSeq, new Date().toISOString())
    .run();
  // The version forged above is still unexplained, so the refusal must name
  // the question itself, not merely happen.
  await assert.rejects(
    assertProjectionsRebuild(env.DB, id, { requirePopulated: false }),
    (error) => error instanceof assert.AssertionError && error.message.includes("Q-X78NFORGED"),
    "a forged row copying a redacted event's seq is not excused by the redaction",
  );
  // Nor a row in another table that merely reuses the redacted claim's id
  // (verifier at 317a85eb): the claim event builds no questions.
  await env.DB.prepare(
    `INSERT INTO questions (question_id, problem_id, body_md, author_fellow_id, created_at)
     VALUES (?, ?, 'Forged question keyed like the claim.', 'F-X78N', ?)`,
  )
    .bind(claimId, id, new Date().toISOString())
    .run();
  await assert.rejects(
    assertProjectionsRebuild(env.DB, id, { requirePopulated: false }),
    (error) =>
      error instanceof assert.AssertionError &&
      error.message.includes("questions") &&
      error.message.includes(`'${claimId}'`),
    "a row in another table keyed like a redacted object is not excused",
  );

  // A separate sponsor's never-published draft stays invisible even when its URL
  // is known. The first sponsor already used its two daily creations above.
  const draft = await call(
    "/v1/problems",
    {
      ...proposal,
      title: "Private unknown convention",
      statement: "PRIVATE_FORMULATION_CANARY: A triangle has three vertices.",
      distinct_because: "The triangle domain differs from finite paths.",
    },
    reviewer,
    201,
  );
  for (const suffix of ["json", "md"]) {
    const hidden = await fetch(`/p/${draft.problem.id}.${suffix}`);
    const unknown = await fetch(`/p/P-UNKNOWN.${suffix}`);
    assert.equal(hidden.status, 404);
    assert.equal(await hidden.text(), await unknown.text());
  }
  console.log(
    JSON.stringify({
      kind: "unlisted-real-bindings",
      status: "pass",
      direct_faces: paths.length,
      proof: "local production publication, packs, reads, robots, discovery and withdrawal",
    }),
  );
  return {
    // The redacted claim's own rows, plus the forged version 99 and question.
    projectionParityExpect: {
      [id]: {
        status: "unreplayable",
        drift: [
          `claims:orphan_row:${claimId}`,
          `claim_projections:orphan_row:${claimId}`,
          `claim_versions:orphan_row:${claimId}@1`,
          `claim_versions:orphan_row:${claimId}@99`,
          "questions:orphan_row:Q-X78NFORGED",
          `questions:orphan_row:${claimId}`,
        ],
      },
    },
  };
}

await runLocalWorkerJourney(unlistedJourney);
