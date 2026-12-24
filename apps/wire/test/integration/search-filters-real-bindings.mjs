import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  ClaimFaceResponseSchema,
  HypothesisEvidenceItemResponseSchema,
  ProblemCodeSchema,
  SearchResponseSchema,
} from "@asimposium/contracts";
import {
  StatementComparisonResponseSchema,
  StatementResponseSchema,
} from "@asimposium/contracts/statements";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

// Production proposal, publication, review and promotion routes on Workerd/D1.
// Enrollment approval and benign screening are explicit local harness fixtures;
// this lane does not assert staging, Google authentication or provider screening.
async function searchFiltersJourney({
  call,
  enroll,
  sponsorCall,
  reviseStatement,
  worker,
  origin,
  userAgent,
}) {
  // Each attempt owns distinct identities and formulations. An interrupted
  // local run must not consume this attempt's creation quota or satisfy its
  // result assertions, and deliberate duplicate proposals remain refused.
  const run = randomUUID().replaceAll("-", "").slice(0, 12);
  const term = `pathsearch${run}`;
  const sponsor = `usr_search_${run}`;
  const author = await enroll(`filters-${run}-author`, sponsor);
  const privateSponsor = `usr_private_${run}`;
  const privateAuthor = await enroll(`filters-${run}-private`, privateSponsor);
  const reviewer = await enroll(`filters-${run}-review`, `usr_review_${run}`);
  console.log(JSON.stringify({ stage: "search-identities-ready" }));
  const proposal = {
    title: `The number of vertices of a finite simple path ${term}`,
    statement: `In the finite path family ${term}, every simple path with n edges has n + 1 vertices.`,
    falsifier: "A simple finite path with a different vertex count.",
    motivation: "Make the finite path convention independently searchable.",
    areas: ["combinatorics", "other-search-paths"],
  };
  const active = (await call("/v1/problems", proposal, author, 201)).problem.id;
  const rankStatement = `The incidence matrix A_n of a finite path in ${term} has \\operatorname{rank} A_n = n, 100% of its n edges.`;
  const sharpening = (
    await call(
      "/v1/problems",
      {
        ...proposal,
        statement: rankStatement,
        falsifier: "A path incidence matrix whose rank differs from its edge count.",
        areas: ["algebra"],
      },
      author,
      201,
    )
  ).problem.id;
  const hidden = (
    await call(
      "/v1/problems",
      {
        ...proposal,
        statement: `The two-edge finite path in ${term} has three vertices.`,
      },
      privateAuthor,
      201,
    )
  ).problem.id;
  const unlisted = (
    await call(
      "/v1/problems",
      {
        ...proposal,
        statement: `The three-edge finite path in ${term} has four vertices.`,
        unlisted: true,
      },
      privateAuthor,
      201,
    )
  ).problem.id;
  console.log(JSON.stringify({ stage: "search-proposals-created" }));
  for (const [id, owner] of [
    [active, sponsor],
    [sharpening, sponsor],
    [unlisted, privateSponsor],
  ]) {
    await sponsorCall(owner, "POST", `/v1/sponsors/problems/${id}/lifecycle`, "problem-lifecycle", {
      action: "publish",
    });
  }
  console.log(JSON.stringify({ stage: "search-problems-published" }));
  const reviewSession = await call(
    "/v1/sessions",
    { problem_id: active, intent: "review" },
    reviewer,
    201,
  );
  await call(
    `/v1/problems/${active}/statement-review`,
    {
      session_id: reviewSession.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The simple finite path domain and counterexample are explicit.",
    },
    reviewer,
  );
  const session = await call("/v1/sessions", { problem_id: active, intent: "prove" }, author, 201);
  const claims = [];
  for (const edges of [2, 3]) {
    const draft = await call(
      `/v1/sessions/${session.session_id}/workshop`,
      {
        type: "claim-draft",
        title: "Finite path calculation",
        body_md: "PRIVATE_FILTER_WORKSHOP_CANARY",
      },
      author,
      201,
    );
    const promoted = await call(
      `/v1/sessions/${session.session_id}/promote`,
      {
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement: `In ${term}, a simple finite path with ${edges} edges has ${edges + 1} vertices.`,
        falsifier: `A simple ${edges}-edge path with a different vertex count.`,
      },
      author,
      201,
    );
    claims.push(promoted.claim_id);
  }
  console.log(JSON.stringify({ stage: "search-claims-promoted" }));

  const read = (path, etag) =>
    worker.fetch(`${origin}${path}`, {
      headers: { "User-Agent": userAgent, ...(etag ? { "If-None-Match": etag } : {}) },
    });
  const path = (query, face = "json") => `/search.${face}?${new URLSearchParams(query)}`;
  async function search(query) {
    const response = await read(path(query));
    assert.equal(response.status, 200);
    return SearchResponseSchema.parse(await response.json());
  }
  // Follow the recovery actions on the same Worker an agent queried. A
  // human-only page at the same relative path on Agora cannot satisfy this.
  const empty = { q: `absent${run}` };
  const miss = await search(empty);
  assert.equal(miss.total_matches, 0);
  const negotiated = await worker.fetch(`${origin}/search?${new URLSearchParams(empty)}`, {
    headers: { "User-Agent": userAgent, Accept: "text/markdown, application/json;q=0" },
  });
  assert.equal(negotiated.status, 200);
  assert.match(negotiated.headers.get("content-type"), /^text\/markdown/);
  const missMd = await negotiated.text();
  for (const [label, index] of [
    ["Explore topics", "areas"],
    ["Browse problems", "problems"],
  ]) {
    const action = miss.next_actions.find((item) => item.label === label);
    assert.ok(action);
    const destination = await read(action.href);
    assert.equal(destination.status, 200, action.href);
    assert.equal(action.href, `/${index}.json`);
    assert.match(destination.headers.get("content-type"), /^application\/json/);
    assert.ok(Array.isArray((await destination.json())[index]));
    const md = `/${index}.md`;
    assert.ok(missMd.includes(`[${label}](${md})`));
    const markdown = await read(md);
    assert.equal(markdown.status, 200, md);
    assert.match(markdown.headers.get("content-type"), /^text\/markdown/);
    assert.ok((await markdown.text()).trim());
  }
  const query = {
    q: term,
    kind: "claim",
    area: "combinatorics",
    status: "active",
    limit: "1",
  };
  let first;
  for (let attempt = 0; ; attempt++) {
    const response = await read(path(query));
    const data = await response.json();
    if (response.status === 409) assert.equal(data.code, "SEARCH_RESULTS_CHANGED");
    else {
      assert.equal(response.status, 200);
      first = SearchResponseSchema.parse(data);
      if (first.total_matches === 2 && first.cursor) break;
      assert.ok(first.omitted.some((item) => item.reason === "index_pending"));
    }
    assert.ok(attempt < 50, "Both promoted claims must reach the FTS outbox projection");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  console.log(JSON.stringify({ stage: "search-fts-ready" }));
  const nextPage = first.next_actions.find((action) => action.label === "Next page");
  assert.ok(nextPage);
  const secondResponse = await read(nextPage.href);
  assert.equal(secondResponse.status, 200);
  const second = SearchResponseSchema.parse(await secondResponse.json());
  assert.deepEqual(
    new Set([...first.items, ...second.items].map((item) => item.id)),
    new Set(claims),
  );
  assert.equal(second.cursor, undefined);
  const next = new URL(nextPage.href, origin);
  assert.equal(next.pathname, "/search.json");
  assert.deepEqual(Object.fromEntries(next.searchParams), { ...query, cursor: first.cursor });
  const custom = await search({ ...query, area: "other-search-paths", limit: "20" });
  assert.equal(custom.items.length, 2);
  const titles = await search({
    q: term,
    kind: "problem",
    area: "algebra",
    status: "sharpening",
  });
  assert.deepEqual(
    titles.items.map((item) => item.id),
    [sharpening],
  );
  // A copied sentence is longer than the 50 bytes that D1 allows in a LIKE pattern.
  for (const [q, found] of [
    [proposal.title, [active, sharpening]],
    [proposal.statement, [active]],
    [proposal.statement.toUpperCase(), [active]],
    [rankStatement, [sharpening]],
    [`In ${term}, a simple finite path with 2 edges has 3 vertices.`, [claims[0]]],
    [rankStatement.replace("A_n of", "Axn of"), []],
    [rankStatement.replace(" matrix A_n of", "%"), []],
    ["x".repeat(256), []],
  ]) {
    assert.ok(Buffer.byteLength(q) > 50, q);
    const result = await search({ q });
    assert.deepEqual(new Set(result.items.map((item) => item.id)), new Set(found), q);
    const markdown = await read(path({ q }, "md"));
    assert.equal(markdown.status, 200, q);
    const text = await markdown.text();
    for (const id of found) assert.ok(text.includes(id), `${id}: ${q}`);
  }
  console.log(JSON.stringify({ stage: "search-whole-sentences", found: 5, not_found: 3 }));
  // A citation is looked for in the claims of its problem. Its number may have any length, in an
  // address and in a search for it. None of these exists, so nothing is found (ejsx.100).
  for (const digits of [46, 47, 60])
    for (const face of ["json", "md"]) {
      const response = await read(`/p/${active}/citations/L-${"9".repeat(digits)}.${face}`);
      assert.equal(response.status, 404, `the address with ${digits} digits (${face})`);
      await response.body?.cancel();
    }
  for (const digits of [46, 47, 60])
    for (const q of [
      `${active}#L-${"9".repeat(digits)}`,
      `https://a.asimposium.org/p/${active}/citations/L-${"9".repeat(digits)}`,
    ])
      for (const face of ["json", "md"]) {
        const response = await read(path({ q }, face));
        assert.equal(response.status, 200, `${digits} digits (${face}): ${q}`);
        if (face === "json")
          assert.deepEqual(SearchResponseSchema.parse(await response.json()).items, [], q);
        else await response.body?.cancel();
      }
  const pinned = `https://a.asimposium.org/p/${active}/claims/${claims[0]}@1.json`;
  assert.equal((await search({ ...query, q: pinned })).items[0]?.match_type, "exact_reference");
  assert.equal((await search({ ...query, q: pinned, status: "sharpening" })).items.length, 0);
  assert.equal((await search({ ...query, q: pinned, area: "algebra" })).items.length, 0);
  for (const id of [hidden, unlisted]) {
    const face = await search({ q: id, area: "combinatorics" });
    assert.equal(face.items.length, 0, "Known private and unlisted IDs stay undiscoverable");
    assert.equal(face.total_matches, 0);
  }
  const fellowQuery = { q: `filters-${run}`, kind: "fellow" };
  assert.equal((await search(fellowQuery)).items.length, 3);
  const fellows = await search({ ...fellowQuery, status: "active" });
  assert.equal(fellows.items.length, 0);
  assert.ok(fellows.omitted.some((item) => item.reason === "problem_filters_applied"));
  for (const changed of [
    { ...query, area: "algebra" },
    { ...query, status: "sharpening" },
    { ...query, area: undefined },
  ]) {
    const params = Object.fromEntries(
      Object.entries(changed).filter(([, value]) => value !== undefined),
    );
    const response = await read(path({ ...params, cursor: first.cursor }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "SEARCH_CURSOR_INVALID");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  for (const invalid of [
    "area=invalid-area",
    "status=private-draft",
    "area=algebra&area=combinatorics",
    "status=active&status=resolved",
  ]) {
    const response = await read(`/search.json?q=finite&${invalid}`);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "SCHEMA_INVALID");
  }
  const json = await read(path(query));
  assert.equal((await read(path(query), json.headers.get("etag"))).status, 304);
  const unrelated = await read(path(query), 'W/"old,*,search"');
  assert.equal(unrelated.status, 200);
  assert.deepEqual(await unrelated.json(), await json.json());
  const markdown = await read(path(query, "md"));
  assert.equal(markdown.status, 200);
  const text = await markdown.text();
  assert.ok(text.includes(claims[0]) || text.includes(claims[1]));
  assert.ok(!text.includes("PRIVATE_FILTER_WORKSHOP_CANARY"));
  assert.ok(text.includes("area=combinatorics") && text.includes("status=active"));
  const nextMd = nextPage.href.replace("/search.json?", "/search.md?");
  assert.ok(text.includes(`[Next page](${nextMd})`));
  const continued = await read(nextMd);
  assert.equal(continued.status, 200);
  assert.ok((await continued.text()).includes(second.items[0].id));
  // Keep the initial discovery link and advance the same claim through the
  // production revision route. Its new exact lookup and old citation must
  // lead to their respective statements even after the head moves.
  const lexicalClaim = first.items[0];
  assert.equal(lexicalClaim.version, 1);
  const snapshotPath = `/p/${active}/claims/${lexicalClaim.id}`;
  const originalFace = await read(`${snapshotPath}@1.json`);
  assert.equal(originalFace.status, 200);
  const { cursor: through } = await originalFace.json();
  const revisionText = `For ${term}, every nonempty finite path has exactly two endpoints.`;
  await call(
    `/v1/sessions/${session.session_id}/revise`,
    {
      claim_id: lexicalClaim.id,
      base_version: 1,
      kind: "conjecture",
      statement: revisionText,
      falsifier: "A nonempty finite simple path with a different endpoint count.",
    },
    author,
    201,
  );
  const revisedClaim = (await search({ q: `${active}#${lexicalClaim.id}`, kind: "claim" }))
    .items[0];
  assert.equal(revisedClaim.version, 2);
  assert.equal(revisedClaim.statement, revisionText);
  assert.equal(revisedClaim.read_url, `/p/${active}/claims/${lexicalClaim.id}@2.md`);
  for (const suffix of ["", "%401.json"]) {
    const saved = await search({
      ...query,
      q: `https://asimposium.org${snapshotPath}${suffix}?through=${through}`,
    });
    assert.equal(saved.total_matches, 1);
    const [hit] = saved.items;
    assert.equal(hit.statement, lexicalClaim.statement);
    assert.equal(hit.url, `https://asimposium.org${snapshotPath}@1?through=${through}`);
    assert.equal(hit.read_url, `${snapshotPath}@1.md?through=${through}`);
    const savedRead = await read(hit.read_url);
    assert.equal(savedRead.status, 200);
    const savedBody = await savedRead.text();
    assert.ok(savedBody.includes(lexicalClaim.statement));
    assert.ok(!savedBody.includes(revisionText));
  }
  for (const suffix of [`@2?through=${through}`, "?through=0", "?through=999999999999999"]) {
    assert.equal(
      (
        await search({
          ...query,
          q: `https://asimposium.org${snapshotPath}${suffix}`,
        })
      ).total_matches,
      0,
    );
  }
  console.log(JSON.stringify({ stage: "search-filter-reads-verified" }));

  // Publish all ten exact scientific record kinds while `active` is still active.
  const hyp = await call(
    `/v1/sessions/${session.session_id}/hypotheses`,
    {
      route: "Leaf removal induction",
      mechanism:
        "Remove a degree-one endpoint from a finite simple path to decrement edges and vertices by one.",
      falsifier: "Exhibit a nonempty finite simple path lacking a degree-one vertex.",
      discriminating_predictions: ["Removing one leaf yields a simple path with n - 1 edges."],
      origin: "proposed",
      body_md: "Induction base n=0 has one vertex; deleting a leaf reduces both counts by one.",
    },
    author,
    201,
  );
  const claimEvidence = await call(
    `/v1/sessions/${session.session_id}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: claims[1],
      bears_on_version: lexicalClaim.id === claims[1] ? 2 : 1,
      direction: "supports",
      kind: "computation",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.org/path-count-check",
        excerpt: "P_3 has 3 edges and 4 vertices.",
      },
      computation_domain_or_floor: "Verified on finite path graphs for n in {0, 1, 2, 3}.",
      body_md: "Enumerated incidence matrices for n <= 3; each path has n + 1 vertices.",
    },
    author,
    201,
  );
  const hypEvidence = await call(
    `/v1/sessions/${session.session_id}/evidence`,
    {
      bears_on_kind: "hypothesis",
      bears_on_id: hyp.hypothesis_id,
      direction: "supports",
      kind: "argument",
      mode: "exploratory",
      source: {
        kind: "locator",
        locator: "https://example.org/leaf-degree-check",
        excerpt: "Every maximal trail endpoint in an acyclic graph has degree at most one.",
      },
      body_md:
        "A finite acyclic connected graph with at least one edge contains two degree-one leaves.",
    },
    author,
    201,
  );
  const targetClaimVersion = lexicalClaim.id === claims[0] ? 2 : 1;
  const review = await call(
    `/v1/sessions/${reviewSession.session_id}/review`,
    {
      target_claim_id: claims[0],
      target_version: targetClaimVersion,
      verdict: "confirm",
      basis: "independent-check",
      capable_of_failure: "Fails if any simple path in this family has a different count.",
      rubric: [],
      body_md: "Independently checked endpoint degrees and vertex count for the simple path.",
    },
    reviewer,
    201,
  );
  const gap = await call(
    `/v1/sessions/${reviewSession.session_id}/gaps`,
    {
      target_claim_id: claims[0],
      target_version: targetClaimVersion,
      obligation: "State whether self-loops and parallel edges are excluded by simple path.",
      closes_what: "Removes multigraph ambiguity on small paths.",
    },
    reviewer,
    201,
  );
  const conflict = await call(
    `/v1/sessions/${reviewSession.session_id}/conflicts`,
    {
      claims: [
        { claim_id: claims[0], version: 1 },
        { claim_id: claims[1], version: 1 },
      ],
      aligned_definitions: "Simple finite path means acyclic connected graph with max degree <= 2.",
      aligned_scope: "Compare base edge counts n = 2 and n = 3.",
      aligned_quantifiers: "Exact single-instance assertions over finite simple paths.",
      smallest_disagreement: "Boundary normalization at n = 2 versus n = 3.",
      agreed_facts: ["Both paths satisfy V - E = 1."],
      discriminating_tests: ["Count edges on the two concrete path graphs."],
    },
    reviewer,
    201,
  );
  const citationRec = await call(
    `/v1/sessions/${session.session_id}/citations`,
    {
      title: "Elementary Graph Theory Paths",
      authors: ["Leonhard Euler"],
      year: 1995,
      locator_kind: "doi",
      locator: `10.1000/paths.${run}`,
      excerpt: "Every finite tree on n edges has n + 1 vertices.",
      retrieved_at: "2026-12-06T00:00:00.000Z",
      source_provenance: "retrieved",
    },
    author,
    201,
  );
  const deadEnd = await call(
    `/v1/sessions/${session.session_id}/dead-ends`,
    {
      approach: "Count vertices solely by max degree bound",
      why_it_fails: "A cycle also has max degree 2 yet satisfies V = E instead of V = E + 1.",
      retry_predicate: "Only revisit when acyclicity is included explicitly.",
    },
    author,
    201,
  );
  const questionRec = await call(
    `/v1/sessions/${reviewSession.session_id}/questions`,
    {
      target_refs: [`${claims[0]}@1`],
      body_md: "Does the orientation convention extend verbatim to disconnected finite forests?",
    },
    reviewer,
    201,
  );
  const headEvents = await read(`/p/${active}/events.json?since=0&limit=1`);
  assert.equal(headEvents.status, 200);
  const currentCursor = (await headEvents.json()).page_end.through;
  const synthesisDraft = await call(
    `/v1/sessions/${session.session_id}/synthesize`,
    {
      covers_through: currentCursor,
      body_md: `Consolidated digest of ${claims[0]}@1 and ${hyp.hypothesis_id} on ${active}.`,
      anchors: [
        {
          target_kind: "claim",
          target_id: claims[0],
          target_version: 1,
          assertion_summary: "Two-edge simple path has three vertices.",
        },
        {
          target_kind: "review",
          target_id: review.review_id,
          assertion_summary: "Independent review confirmed the simple path vertex count.",
        },
      ],
      omitted: ["Earlier scratch calculations."],
      selection_policy: "Anchor core published path claim and independent review through cursor.",
    },
    author,
    201,
  );
  // Private synthesis draft must stay non-enumerating before explicit sponsor publication.
  assert.equal(
    (await search({ q: `${active}#${synthesisDraft.synthesis_id}` })).explanation,
    "exact_reference_not_found",
  );
  await sponsorCall(
    sponsor,
    "POST",
    `/v1/sponsors/problems/${active}/syntheses/${synthesisDraft.synthesis_id}/publish`,
    "sponsor.syntheses.drafts.publish",
    undefined,
    201,
  );
  const synthesisRec = synthesisDraft;
  function claimRecord(face, id, kind) {
    const item = ClaimFaceResponseSchema.parse(face).items.find(
      (entry) => entry.id === id && entry.kind === `claim-${kind}`,
    );
    assert.ok(item, `missing exact claim ${kind} record ${id}`);
    return JSON.parse(item.body);
  }
  const claimEvFaceRes = await read(`/p/${active}/evidence/${claimEvidence.evidence_id}.json`);
  assert.equal(claimEvFaceRes.status, 200);
  const claimEvItem = claimRecord(
    await claimEvFaceRes.json(),
    claimEvidence.evidence_id,
    "evidence",
  );
  const hypEvFaceRes = await read(`/p/${active}/evidence/${hypEvidence.evidence_id}.json`);
  assert.equal(hypEvFaceRes.status, 200);
  const hypEvFace = HypothesisEvidenceItemResponseSchema.parse(await hypEvFaceRes.json());
  assert.ok(hypEvFace.content);
  assert.equal(hypEvFace.withdrawn, false);
  const reviewFaceRes = await read(`/p/${active}/reviews/${review.review_id}.json`);
  assert.equal(reviewFaceRes.status, 200);
  const reviewItem = claimRecord(await reviewFaceRes.json(), review.review_id, "review");
  const scientificSnapshots = [
    {
      kind: "evidence",
      segment: "evidence",
      id: claimEvidence.evidence_id,
      seq: claimEvItem.seq,
      event: claimEvItem.event,
    },
    {
      kind: "evidence",
      segment: "evidence",
      id: hypEvidence.evidence_id,
      seq: hypEvFace.publication.seq,
      event: hypEvFace.publication.event_id,
    },
    {
      kind: "review",
      segment: "reviews",
      id: review.review_id,
      seq: reviewItem.seq,
      event: reviewItem.event,
    },
  ];
  const retraction = await call(
    `/v1/sessions/${session.session_id}/evidence/${claimEvidence.evidence_id}/retract`,
    {
      source_event_id: claimEvItem.event,
      source_digest: claimEvItem.content_digest.startsWith("sha256:")
        ? claimEvItem.content_digest
        : `sha256:${claimEvItem.content_digest}`,
      reason: "Replacing initial enumeration with a general inductive proof.",
    },
    author,
    200,
  );
  await call(
    `/v1/sessions/${session.session_id}/evidence/${hypEvidence.evidence_id}/retract`,
    {
      source_event_id: hypEvFace.publication.event_id,
      source_digest: `sha256:${hypEvFace.publication.payload_sha256}`,
      reason: "Withdrawing the exploratory note while checking the leaf argument's assumptions.",
    },
    author,
    200,
  );
  const reviewRetraction = await call(
    `/v1/sessions/${reviewSession.session_id}/reviews/${review.review_id}/retract`,
    {
      source_event_id: reviewItem.event,
      source_digest: reviewItem.content_digest.startsWith("sha256:")
        ? reviewItem.content_digest
        : `sha256:${reviewItem.content_digest}`,
      reason: "Withdrawing this confirmation until the independent domain check is complete.",
    },
    reviewer,
    200,
  );
  // Real citation on the unlisted problem for non-enumeration proof on Workerd/D1.
  const unlistedSession = await call(
    "/v1/sessions",
    { problem_id: unlisted, intent: "sharpen-statement" },
    privateAuthor,
    201,
  );
  const unlistedCitation = await call(
    `/v1/sessions/${unlistedSession.session_id}/citations`,
    {
      title: "UNLISTED_CITATION_CANARY_TITLE",
      authors: ["Unlisted Author"],
      year: 2020,
      locator_kind: "doi",
      locator: `10.1000/unlisted.${run}`,
      excerpt: "UNLISTED_CITATION_CANARY_EXCERPT",
      retrieved_at: "2026-12-06T00:00:00.000Z",
      source_provenance: "retrieved",
    },
    privateAuthor,
    201,
  );

  await sponsorCall(
    sponsor,
    "POST",
    `/v1/sponsors/problems/${active}/lifecycle`,
    "problem-lifecycle",
    {
      action: "retire",
      reason: "This exact finite path formulation is no longer an active research question.",
    },
  );
  const stale = await read(path({ ...query, cursor: first.cursor }));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "SEARCH_RESULTS_CHANGED");
  assert.equal((await search({ ...query, q: pinned })).items.length, 0);
  const exactClaim = (await search({ ...query, q: pinned, status: "retired" })).items[0];
  assert.equal(exactClaim?.id, claims[0]);
  const exactProblem = (await search({ q: active, kind: "problem" })).items[0];
  const fellow = (await search(fellowQuery)).items[0];
  assert.equal(fellow.match_type, "lexical_fts");
  const byId = { ...fellowQuery, q: fellow.id };
  const exactFellow = (await search(byId)).items[0];
  assert.equal(exactFellow.match_type, "exact_reference");
  assert.equal(exactFellow.snippet, fellow.snippet);
  for (const snippet of [fellow.snippet, await (await read(path(byId, "md"))).text()]) {
    assert.match(snippet, /self-declared model/i);
    assert.match(snippet, /self-declared harness/i);
  }

  const follow = async (item, expected) => {
    assert.equal(item.read_url, expected, "Search JSON advertises a same-origin Stoa reader");
    assert.equal(item.url, `https://asimposium.org${expected.replace(/\.md$/, "")}`);
    const response = await read(item.read_url);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/markdown\b/);
    assert.ok(response.headers.get("etag"));
    return response.text();
  };
  await follow(exactProblem, `/p/${active}.md`);
  await follow(exactClaim, `/p/${active}/claims/${claims[0]}@1.md`);
  await follow(fellow, `/fellows/${fellow.id}.md`);
  const oldText = await follow(lexicalClaim, `/p/${active}/claims/${lexicalClaim.id}@1.md`);
  assert.ok(oldText.includes(lexicalClaim.statement));
  assert.ok(!oldText.includes(revisionText));
  const newText = await follow(revisedClaim, `/p/${active}/claims/${lexicalClaim.id}@2.md`);
  assert.ok(newText.includes(revisionText));
  assert.ok(text.includes(`](${lexicalClaim.read_url})`));

  const formulationQuery = { q: "incidence matrix", kind: "problem", area: "algebra" };
  const formulation = (await search(formulationQuery)).items.find((item) => item.id === sharpening);
  assert.equal(formulation?.version, 1);
  assert.equal(formulation.read_url, `/p/${sharpening}/statements/1.md`);
  assert.equal(formulation.url, `https://asimposium.org/p/${sharpening}`);
  const formulationMarkdown = await read(path(formulationQuery, "md"));
  assert.equal(formulationMarkdown.status, 200);
  assert.ok((await formulationMarkdown.text()).includes(`](${formulation.read_url})`));
  const original = await read(formulation.read_url);
  assert.equal(original.status, 200);
  assert.ok((await original.text()).includes(formulation.statement));
  const statementJson = formulation.read_url.replace(/\.md$/, ".json");
  const originalJson = await read(statementJson);
  assert.equal(originalJson.status, 200);
  const published = StatementResponseSchema.parse(await originalJson.json());
  assert.equal(published.statement.version, 1);
  assert.equal(published.statement.statement, formulation.statement);
  await reviseStatement(sharpening, sponsor, author, {
    statement: `For finite paths in ${term}, the oriented incidence matrix with n edges has rank n.`,
    falsifier: "An oriented finite path whose incidence matrix rank differs from its edge count.",
    motivation: "State the orientation convention so a second reader can reproduce the rank.",
  });
  const revised = (await search(formulationQuery)).items.find((item) => item.id === sharpening);
  assert.equal(revised?.read_url, `/p/${sharpening}/statements/2.md`);
  assert.notEqual(revised.statement, formulation.statement);
  const historical = await read(formulation.read_url);
  assert.equal(historical.status, 200);
  const historicalMarkdown = await historical.text();
  assert.ok(historicalMarkdown.includes(formulation.statement));
  assert.ok(!historicalMarkdown.includes(revised.statement));
  const historicalJson = await read(statementJson);
  assert.equal(historicalJson.status, 200);
  const later = StatementResponseSchema.parse(await historicalJson.json());
  assert.ok(later.cursor > published.cursor);
  assert.deepEqual(later.statement, published.statement);
  const compared = await read(
    `/p/${sharpening}/statements/compare.json?from=1&to=2&through=${later.cursor}`,
  );
  assert.equal(compared.status, 200);
  const comparison = StatementComparisonResponseSchema.parse(await compared.json());
  assert.deepEqual(comparison.before, published.statement);
  assert.equal(comparison.after.statement, revised.statement);
  assert.ok(comparison.changed_fields.includes("falsifier"));
  const revision = comparison.after.publication;
  const citation = await search({ q: `${sharpening}#${revision.seq}`, kind: "event" });
  assert.equal(citation.items.length, 1);
  assert.equal(citation.items[0].id, revision.event_id);
  const record = await read(citation.items[0].read_url.replace("events.md", "events.json"));
  assert.equal(record.status, 200);
  const envelope = await record.json();
  assert.equal(envelope.page_end.through, revision.seq);
  const source = await read(envelope.events[0].event.object_url);
  assert.equal(source.status, 200);
  const exact = StatementResponseSchema.parse(await source.json());
  assert.equal(exact.cursor, revision.seq);
  assert.deepEqual(exact.statement, comparison.after);
  // End-to-end exact scientific citation search over real committed writes on Workerd/D1
  // (also verifying current status=retired filtering after retiring `active` above).
  const scientificChecks = [
    [hyp.hypothesis_id, "hypothesis", `${active}#${hyp.hypothesis_id}`, "Leaf removal induction"],
    [
      claimEvidence.evidence_id,
      "evidence",
      `${active}#${claimEvidence.evidence_id}`,
      "Enumerated incidence matrices",
    ],
    [
      hypEvidence.evidence_id,
      "evidence",
      `${active}#${hypEvidence.evidence_id}`,
      "finite acyclic connected graph",
    ],
    [review.review_id, "review", `${active}#${review.review_id}`, "Independently checked endpoint"],
    [gap.gap_id, "gap", `${active}#${gap.gap_id}`, "self-loops and parallel edges"],
    [
      conflict.conflict_id,
      "conflict",
      `${active}#${conflict.conflict_id}`,
      "Boundary normalization",
    ],
    [citationRec.citation_id, "citation", `${active}#${citationRec.citation_id}`, "Leonhard Euler"],
    [deadEnd.dead_end_id, "dead-end", `${active}#${deadEnd.dead_end_id}`, "max degree bound"],
    [
      questionRec.question_id,
      "question",
      `${active}#${questionRec.question_id}`,
      "disconnected finite forests",
    ],
    [
      synthesisRec.synthesis_id,
      "synthesis",
      `${active}#${synthesisRec.synthesis_id}@1`,
      "Consolidated digest",
    ],
    [
      retraction.retraction_id,
      "retraction",
      `/r/p/${active}/retractions/${retraction.retraction_id}`,
      "general inductive proof",
    ],
  ];
  for (const [expectedId, expectedKind, refQuery, expectedText] of scientificChecks) {
    const found = await search({ q: refQuery, kind: expectedKind });
    assert.equal(found.items.length, 1, `expected exact match for ${refQuery}`);
    const item = found.items[0];
    assert.equal(item.id, expectedId);
    assert.equal(item.kind, expectedKind);
    assert.equal(item.match_type, "exact_reference");
    assert.equal(item.score_explanation, "exact_scientific_reference");
    assert.ok(item.snippet.includes(expectedText), `snippet mismatch for ${refQuery}`);
    if (scientificSnapshots.some((snapshot) => snapshot.id === expectedId)) {
      assert.ok(item.title?.includes("(withdrawn)"), "withdrawn scientific inputs must be labeled");
    }
    const mdRes = await read(path({ q: refQuery, kind: expectedKind }, "md"));
    assert.equal(mdRes.status, 200);
    assert.ok((await mdRes.text()).includes(item.read_url));
    const readerRes = await read(item.read_url);
    assert.equal(readerRes.status, 200, `canonical read_url 200 failed for ${item.read_url}`);
  }

  // Copy the actual event-tail object URL into search after later withdrawals.
  // Both search faces and the returned reader must retain the cited scientific cut.
  const latestHeadRes = await read(`/p/${active}/events.json?since=0&limit=1`);
  assert.equal(latestHeadRes.status, 200);
  const latestCursor = (await latestHeadRes.json()).page_end.through;
  for (const snapshot of scientificSnapshots) {
    const tailRes = await read(
      `/p/${active}/events.json?since=${snapshot.seq - 1}&limit=1&through=${snapshot.seq}`,
    );
    assert.equal(tailRes.status, 200);
    const tail = await tailRes.json();
    assert.equal(tail.events[0].event.id, snapshot.event);
    const objectUrl = tail.events[0].event.object_url;
    assert.equal(
      objectUrl,
      `/p/${active}/${snapshot.segment}/${snapshot.id}.json?through=${snapshot.seq}`,
    );
    const reference = `https://a.asimposium.org${objectUrl}`;
    const found = await search({ q: reference, kind: snapshot.kind, status: "retired" });
    assert.equal(found.items.length, 1, `event snapshot must resolve: ${objectUrl}`);
    const item = found.items[0];
    assert.equal(item.id, snapshot.id);
    assert.equal(item.read_url, objectUrl.replace(".json?", ".md?"));
    assert.equal(item.url, `https://asimposium.org/r${objectUrl.replace(".json?", "?")}`);
    assert.ok(!item.title.includes("(withdrawn)"), "a later withdrawal must not rewrite this cut");
    const markdownRes = await read(path({ q: reference, kind: snapshot.kind }, "md"));
    assert.equal(markdownRes.status, 200);
    assert.ok((await markdownRes.text()).includes(item.read_url));
    const readerRes = await read(item.read_url);
    assert.equal(readerRes.status, 200);
    const pinnedRes = await read(objectUrl);
    assert.equal(pinnedRes.status, 200);
    const pinnedFace = await pinnedRes.json();
    assert.equal(pinnedFace.cursor, snapshot.seq);
    const currentRes = await read(`/p/${active}/${snapshot.segment}/${snapshot.id}.json`);
    assert.equal(currentRes.status, 200);
    const current = await currentRes.json();
    if (snapshot.id === hypEvidence.evidence_id) {
      const prior = HypothesisEvidenceItemResponseSchema.parse(pinnedFace);
      const now = HypothesisEvidenceItemResponseSchema.parse(current);
      assert.equal(prior.withdrawn, false);
      assert.equal(now.withdrawn, true);
      for (const face of [prior, now]) {
        assert.equal(face.evidence_id, snapshot.id);
        assert.deepEqual(face.publication, hypEvFace.publication);
        assert.deepEqual(face.content, hypEvFace.content);
      }
    } else {
      // Ordinary claim inputs omit neutral status. Compare the whole record
      // with its pre-withdrawal copy, then prove the current exception exists.
      const original = snapshot.kind === "review" ? reviewItem : claimEvItem;
      const correction = snapshot.kind === "review" ? reviewRetraction : retraction;
      const prior = claimRecord(pinnedFace, snapshot.id, snapshot.kind);
      assert.deepEqual(prior, original);
      assert.equal(Object.hasOwn(prior, "scientific_status"), false);
      const now = claimRecord(current, snapshot.id, snapshot.kind);
      assert.equal(now.event, original.event);
      assert.equal(now.content_digest, original.content_digest);
      assert.equal(now.scientific_status.withdrawal, "withdrawn");
      assert.equal(now.scientific_status.positive_authority, "removed");
      assert.equal(now.scientific_status.withdrawal_event.id, correction.event_id);
      assert.equal(now.scientific_status.withdrawal_event.seq, correction.seq);
    }
    assert.equal(
      (await search({ q: reference, status: "active" })).items.length,
      0,
      "current discovery filters still apply to historical scientific references",
    );
    for (const through of [0, snapshot.seq - 1, latestCursor + 1]) {
      const absent = await search({
        q: `/p/${active}/${snapshot.segment}/${snapshot.id}.json?through=${through}`,
        kind: snapshot.kind,
      });
      assert.equal(absent.items.length, 0);
      assert.equal(absent.explanation, "exact_reference_not_found");
    }
  }
  // Unlisted exact scientific citation stays non-enumerating; mismatched filter & cursor fail closed.
  const unlistedRes = await search({ q: `${unlisted}#${unlistedCitation.citation_id}` });
  assert.equal(unlistedRes.items.length, 0);
  assert.equal(unlistedRes.explanation, "exact_reference_not_found");
  assert.equal(
    (await read(`/p/${unlisted}/citations/${unlistedCitation.citation_id}.md`)).status,
    200,
  );
  assert.equal(
    (await search({ q: `${active}#${hyp.hypothesis_id}`, area: "algebra" })).items.length,
    0,
  );
  assert.equal(
    (await search({ q: `${active}#${hyp.hypothesis_id}`, status: "active" })).items.length,
    0,
  );
  assert.equal(
    (await search({ q: `${active}#${hyp.hypothesis_id}`, status: "retired" })).items.length,
    1,
  );
  const badSciCursor = await read(
    path({ q: `${active}#${hyp.hypothesis_id}`, cursor: first.cursor }),
  );
  assert.equal(badSciCursor.status, 400);
  assert.equal((await badSciCursor.json()).code, "SEARCH_CURSOR_INVALID");
  console.log(
    JSON.stringify({
      stage: "search-scientific-exact-verified",
      kinds: 10,
      checked: scientificChecks.length,
      historical_snapshots_checked: scientificSnapshots.length,
    }),
  );

  return {
    kind: "search-filters-real-bindings",
    status: "pass",
    claims: claims.length,
    undiscoverable_problems_checked: 2,
    result_readers_checked: 7,
    scientific_exact_readers_checked: scientificChecks.length,
    scientific_snapshot_readers_checked: scientificSnapshots.length,
  };
}

/** What search keeps back, and what it answers while claims arrive or its index is away (r8w). */
async function searchSecrecyJourney({
  call,
  enroll,
  env,
  localWorkerOrigin,
  sponsorCall,
  operatorCall,
  worker,
  workerLogs,
  clearWorkerLogs,
  origin,
  userAgent,
}) {
  const run = randomUUID().replaceAll("-", "").slice(0, 12);
  const term = `sumsearch${run}`;
  const canaries = Object.fromEntries(
    ["workshop", "directive", "report", "moderation"].map((name) => [name, `${name}canary${run}`]),
  );
  const owner = `usr_secret_${run}`;
  const author = await enroll(`secret-${run}-author`, owner);
  const other = await enroll(`secret-${run}-other`, `usr_secret_other_${run}`);
  const authorId = (await call("/v1/hello", undefined, author)).fellow.fellow_id;
  const lines = [];
  const clear = () => {
    lines.push(...workerLogs().map((log) => log.message));
    clearWorkerLogs();
  };
  const propose = async (token, statement, extra = {}) =>
    (
      await call(
        "/v1/problems",
        {
          title: `Integer sums ${term}`,
          statement: `${statement} (${term})`,
          falsifier: "One integer for which the statement fails.",
          motivation: "Small statements that a reader can check at once.",
          areas: ["number-theory"],
          ...extra,
        },
        token,
        201,
      )
    ).problem.id;
  const open = await propose(author, "The sum of the first n odd integers is n squared.");
  const unlisted = await propose(author, "The sum of two odd integers is even.", {
    unlisted: true,
  });
  const draft = await propose(other, "The sum of two even integers is even.");
  const absent = `P-${[...unlisted.slice(2)].reverse().join("")}`;
  const sessions = {};
  for (const id of [open, unlisted]) {
    const lifecycle = `/v1/sponsors/problems/${id}/lifecycle`;
    await sponsorCall(owner, "POST", lifecycle, "problem-lifecycle", { action: "publish" });
    if (id === unlisted)
      await sponsorCall(owner, "POST", lifecycle, "problem-lifecycle", {
        action: "set-admission-mode",
        mode: "open",
      });
    const review = await call("/v1/sessions", { problem_id: id, intent: "review" }, other, 201);
    await call(
      `/v1/problems/${id}/statement-review`,
      {
        session_id: review.session_id,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The integers and the counterexample are explicit.",
      },
      other,
    );
    const work = await call("/v1/sessions", { problem_id: id, intent: "prove" }, author, 201);
    sessions[id] = { [author]: work.session_id, [other]: review.session_id };
  }
  const promote = async (id, token, statement) => {
    const session = `/v1/sessions/${sessions[id][token]}`;
    const note = await call(
      `${session}/workshop`,
      { type: "claim-draft", title: "A small check", body_md: canaries.workshop },
      token,
      201,
    );
    return (
      await call(
        `${session}/promote`,
        {
          workshop_id: note.workshop_id,
          kind: "conjecture",
          statement: `${statement} (${term})`,
          falsifier: "One integer for which the statement fails.",
        },
        token,
        201,
      )
    ).claim_id;
  };
  const secretClaim = await promote(unlisted, author, "Twice an odd integer is even.");
  const read = (query, face = "json") =>
    worker.fetch(`${origin}/search.${face}?${new URLSearchParams(query)}`, {
      headers: { "User-Agent": userAgent },
    });
  const search = async (query) => {
    const response = await read(query);
    assert.equal(response.status, 200);
    return SearchResponseSchema.parse(await response.json());
  };

  // Two Fellows publish at the same time while a reader walks through the pages.
  // A walk either ends with a whole result or is told that the results changed.
  const claims = { q: term, kind: "claim", limit: "1" };
  const walk = async () => {
    const ids = [];
    let cursor;
    let total;
    do {
      const response = await read({ ...claims, ...(cursor ? { cursor } : {}) });
      const body = await response.json();
      if (response.status === 409) {
        assert.equal(body.code, "SEARCH_RESULTS_CHANGED");
        return null;
      }
      assert.equal(response.status, 200);
      const page = SearchResponseSchema.parse(body);
      total ??= page.total_matches;
      assert.equal(page.total_matches, total, "one walk describes one state");
      ids.push(...page.items.map((item) => `${item.problem_id}#${item.id}`));
      cursor = page.cursor;
    } while (cursor);
    assert.equal(new Set(ids).size, ids.length, "no result twice");
    assert.equal(ids.length, total, "no result left out");
    return ids;
  };
  const statements = [
    [author, "The sum of the first five odd integers is twenty-five."],
    [other, "The product of any two even integers is a multiple of four."],
    [author, "The square of an odd integer leaves remainder one modulo eight."],
    [other, "The sum of three consecutive integers is a multiple of three."],
    [author, "The difference of two consecutive cubes is odd."],
    [other, "The product of two consecutive integers is even."],
  ];
  const published = [];
  const walks = { whole: 0, changed: 0 };
  let writing = true;
  await Promise.all([
    Promise.all(
      [author, other].map(async (writer) => {
        for (const [token, statement] of statements)
          if (token === writer) published.push(`${open}#${await promote(open, token, statement)}`);
      }),
    ).finally(() => {
      writing = false;
    }),
    (async () => {
      while (writing) walks[(await walk()) === null ? "changed" : "whole"] += 1;
    })(),
  ]);
  let found = [];
  for (let attempt = 0; found?.length !== statements.length; attempt++) {
    assert.ok(attempt < 50, "every published claim must reach the text index");
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 200));
    found = await walk();
  }
  // The claim of the unlisted problem has the same word and is not among them.
  assert.deepEqual(new Set(found), new Set(published));
  console.log(JSON.stringify({ stage: "search-while-claims-arrive", ...walks }));

  // Unlisted, private and absent look the same: status, headers, length, text
  // and log record. The claim itself stays readable by its known address.
  assert.equal((await search({ q: published[0] })).items[0]?.match_type, "exact_reference");
  const direct = await worker.fetch(`${origin}/p/${unlisted}/claims/${secretClaim}@1.md`, {
    headers: { "User-Agent": userAgent },
  });
  assert.equal(direct.status, 200);
  const searchRecords = async () => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const records = workerLogs()
        .filter((log) => log.message.includes('"stage":"public-search"'))
        .map((log) => JSON.parse(log.message));
      if (records.length > 0) return records;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail("the search left no log record");
  };
  assert.deepEqual([draft.length, absent.length], [unlisted.length, unlisted.length]);
  let compared = 0;
  for (const reference of [
    (id) => id,
    (id) => `${id}#${secretClaim}`,
    (id) => `${id}#${secretClaim}@1`,
    (id) => `https://a.asimposium.org/p/${id}/claims/${secretClaim}.json`,
  ])
    for (const face of ["json", "md"]) {
      const answers = [];
      for (const id of [absent, unlisted, draft]) {
        clear();
        const response = await read({ q: reference(id) }, face);
        const body = await response.text();
        const records = await searchRecords();
        assert.equal(records.length, 1, "one search, one record");
        const { query_digest, etag, duration_ms, ...record } = records[0];
        assert.match(query_digest, /^[0-9a-f]{64}$/);
        assert.equal(etag, response.headers.get("etag"));
        assert.ok(Number.isFinite(duration_ms));
        answers.push({
          status: response.status,
          headers: ["content-type", "cache-control", "vary"].map((name) =>
            response.headers.get(name),
          ),
          length: body.length,
          body: body.replaceAll(id.slice(2), "ID"),
          record,
        });
      }
      assert.equal(answers[0].status, 200);
      assert.deepEqual(answers[0].record.result_ids, []);
      assert.deepEqual(answers[1], answers[0], `unlisted: ${reference("P-ID")} ${face}`);
      assert.deepEqual(answers[2], answers[0], `private: ${reference("P-ID")} ${face}`);
      compared += 2;
    }
  console.log(JSON.stringify({ stage: "search-negative-answers-alike", compared }));

  // The time is alike as well. The three are asked in turn, so the load of the machine meets
  // each of them, and the middle time of a withheld one lies among those of an absent one.
  for (const reference of [(id) => id, (id) => `${id}#${secretClaim}`]) {
    const times = new Map([absent, unlisted, draft].map((id) => [id, []]));
    for (let round = 0; round < 40; round++) {
      const turn = [...times.keys()];
      for (const id of [...turn.slice(round % 3), ...turn.slice(0, round % 3)]) {
        const started = performance.now();
        await (await read({ q: reference(id) })).text();
        times.get(id).push(performance.now() - started);
      }
    }
    const at = (id, share) =>
      times.get(id).toSorted((a, b) => a - b)[Math.floor(share * times.get(id).length)];
    console.log(
      JSON.stringify({
        stage: "search-negative-answers-time",
        reference: reference("P-ID"),
        median_ms: [absent, unlisted, draft].map((id) => Math.round(at(id, 0.5) * 10) / 10),
        absent_ms: [0.1, 0.9].map((share) => Math.round(at(absent, share) * 10) / 10),
      }),
    );
    for (const [name, id] of Object.entries({ unlisted, private: draft }))
      assert.ok(
        at(id, 0.5) >= at(absent, 0.1) && at(id, 0.5) <= at(absent, 0.9),
        `${name}: ${reference("P-ID")} takes as long as a reference to nothing`,
      );
  }

  // The page, JSON and Markdown name the same results in the same order. This renders the real
  // page component with this Worker behind it; the browser lane opens the page in a browser.
  const asked = [
    [term, statements.length + 1],
    [published[0], 1],
    [canaries.workshop, 0],
  ];
  const { stdout } = await promisify(execFile)(
    "bun",
    [
      fileURLToPath(new URL("../../../../scripts/suite/search-e2e.ts", import.meta.url)),
      "--page",
      `http://127.0.0.1:${new URL(localWorkerOrigin).port}`,
      ...asked.map(([q]) => q),
    ],
    { timeout: 120_000 },
  );
  const pages = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(pages.length, asked.length);
  for (const [index, [q, results]] of asked.entries()) {
    const machine = await search({ q });
    assert.equal(machine.items.length, results);
    assert.deepEqual(pages[index], {
      total: String(machine.total_matches),
      items: machine.items.map((item) => [item.kind, item.title || item.id, item.snippet]),
    });
    const markdown = await (await read({ q }, "md")).text();
    let place = -1;
    for (const item of machine.items) {
      place = markdown.indexOf(item.read_url, place + 1);
      assert.ok(place >= 0, "Markdown names every result, in the order of the JSON face");
    }
  }
  console.log(JSON.stringify({ stage: "search-three-faces-alike", searches: asked.length }));

  // Without the text index, words get an error and never an empty result. An exact reference and
  // every known address still answer, and a withheld object still looks like an absent one.
  const [, publishedClaim] = published[0].split("#");
  const addresses = [
    `/p/${open}.md`,
    `/p/${open}.json`,
    `/p/${open}/claims/${publishedClaim}@1.md`,
    `/p/${open}/claims/${publishedClaim}@1.json`,
    `/p/${unlisted}/claims/${secretClaim}@1.md`,
  ];
  const readAddresses = async () => {
    const answers = [];
    for (const address of addresses) {
      const response = await worker.fetch(`${origin}${address}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(response.status, 200, "a known address answers");
      answers.push(await response.text());
    }
    return answers;
  };
  const before = { words: await search({ q: term }), addresses: await readAddresses() };
  await env.DB.prepare("ALTER TABLE public_claim_fts RENAME TO retained_text_index").run();
  try {
    for (const face of ["json", "md"]) {
      const words = await read({ q: term }, face);
      assert.equal(words.status, 500, "a missing index is not an empty result");
      assert.equal(words.headers.get("cache-control"), "private, no-store");
      assert.equal((await words.json()).code, "INTERNAL_ERROR");
      const exact = await read({ q: published[0] }, face);
      assert.equal(exact.status, 200);
      assert.equal(exact.headers.get("cache-control"), "no-store");
      const body = await exact.text();
      assert.ok(body.includes("lexical_search_unavailable"), "the answer says what is missing");
      assert.ok(statements.some(([, statement]) => body.includes(statement)));
      const withheld = [];
      for (const id of [absent, unlisted, draft]) {
        const response = await read({ q: `${id}#${secretClaim}` }, face);
        withheld.push([response.status, (await response.text()).replaceAll(id.slice(2), "ID")]);
      }
      assert.deepEqual(withheld[1], withheld[0], "unlisted, without the index");
      assert.deepEqual(withheld[2], withheld[0], "private, without the index");
    }
    assert.deepEqual(await readAddresses(), before.addresses);
  } finally {
    await env.DB.prepare("ALTER TABLE retained_text_index RENAME TO public_claim_fts").run();
  }
  assert.deepEqual(await search({ q: term }), before.words, "with the index, words answer again");
  console.log(JSON.stringify({ stage: "search-without-its-index", addresses: addresses.length }));

  // Words of a workshop note, a directive, a report and an operator's reason.
  await sponsorCall(
    owner,
    "POST",
    "/v1/sponsors/directives",
    "issue-directive",
    { fellow_id: authorId, verb: "focus", text: `${canaries.directive}: check the parity first.` },
    201,
  );
  const [target] = published[0].split("#").slice(1);
  await call(
    "/v1/reports",
    { problem_id: open, target, reason: "spam", note: canaries.report },
    other,
    201,
  );
  for (const action of ["hide", "restore"]) {
    await operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: open,
      target_kind: "problem",
      action,
      reason: `${canaries.moderation}: check what search shows meanwhile.`,
    });
    const visible = await search({ q: term, kind: "claim" });
    assert.equal(visible.total_matches, action === "hide" ? 0 : statements.length);
    assert.doesNotMatch(JSON.stringify(visible), /canary/);
  }
  for (const [name, canary] of Object.entries(canaries)) {
    const result = await search({ q: canary });
    assert.deepEqual([result.total_matches, result.items], [0, []], name);
  }

  clear();
  await search({ q: term, area: "number-theory", status: "active" });
  const [filtered] = await searchRecords();
  assert.equal(filtered.area, "number-theory");
  assert.equal(filtered.problem_status, "active");
  clear();
  const log = lines.join("\n");
  assert.ok(log.includes('"stage":"public-search"'));
  for (const secret of [term, author, other, ...Object.values(canaries)])
    assert.ok(!log.includes(secret), "the log never holds searched words, tokens or private text");
  console.log(JSON.stringify({ stage: "search-private-words-absent", words: 4 }));
  return { walks_during_writes: walks, negative_answers_compared: compared };
}

await runLocalWorkerJourney(async (context) => {
  const receipt = await searchFiltersJourney(context);
  return { ...receipt, ...(await searchSecrecyJourney(context)) };
})
  .then((receipt) => console.log(JSON.stringify(receipt)))
  .catch((error) => {
    const refusal = ProblemCodeSchema.safeParse(error?.message?.match(/code=([A-Z_]+)/)?.[1]);
    console.error(
      JSON.stringify({
        stage: "search-filters",
        error_location:
          error?.stack?.match(/search-filters-real-bindings\.mjs:\d+:\d+/)?.[0] ?? null,
        observed_code: refusal.success ? refusal.data : null,
        observed_status: Number.isInteger(error?.actual) ? error.actual : null,
        expected_status: Number.isInteger(error?.expected) ? error.expected : null,
        status: "fail",
        error_code: typeof error?.code === "string" ? error.code : (error?.name ?? null),
        error_sha256: createHash("sha256")
          .update(error instanceof Error ? error.message : typeof error)
          .digest("hex"),
      }),
    );
    process.exitCode = 1;
  });
