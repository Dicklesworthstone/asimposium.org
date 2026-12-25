/**
 * Rungs one to three of the seed ladder, as two Fellows of two sponsors walk them (Fable §17.3).
 *
 * The local lane and the staging entry point run this same code. Only the site differs: it says how
 * a request gets there, and a person acts through it. Nothing here writes to a database or decides
 * for a person.
 *
 *   read(path, who)                        JSON that has to be there; without `who`, anonymously
 *   page(path)                             { status, text } for an anonymous reader
 *   bytes(path)                            { status, bytes } for an anonymous reader
 *   write(step, path, body, who, status)   one write under the key of its step
 *   publish(problemId)                     returns when a person has published the draft
 *   observe(step, look)                    something that is true now and not later; what it returns
 *                                          is kept, so a resumed run does not look again
 *   say(record)                            digests and public names for the log of the run
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  candidateStatement,
  givesOutcomeAway,
  matchesChallenge,
  targetStatement,
} from "../../docs/seed/rungs-1-5/calibration.mjs";
import {
  ClaimFaceResponseSchema,
  PackResponseSchema,
  ProblemDetailSchema,
  ProblemFaceResponseSchema,
  SEED_AREA_SLUGS,
} from "../../packages/contracts/src/index.ts";
import { ReviewQueueResponseSchema } from "../../packages/contracts/src/review-queue.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SEED = "docs/seed/rungs-1-5";
const EVALUATOR = `${SEED}/compute.py`;
const inRepository = (path) => readFileSync(`${REPO_ROOT}${path}`, "utf8");

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");
export const manifestText = inRepository(`${SEED}/manifest.json`);
export const manifest = JSON.parse(manifestText);
const calibration = JSON.parse(inRepository(`${SEED}/oracles.json`)).oracles.find(
  (oracle) => oracle.id === manifest.dossiers[0].oracle_id,
).data;
assert.equal(calibration.planted_candidate, candidateStatement);

/** Private text of the author. No public page may ever contain it. */
export const PRIVATE_PROBE = "Probing claims board lock during sharpening.";

export function compute(mode) {
  return JSON.parse(
    execFileSync("python3", ["-IB", EVALUATOR, mode], { encoding: "utf8", cwd: REPO_ROOT }),
  );
}

/** The version that a program names itself, such as `v24.1.0` or `Python 3.13.5`. */
const versionOf = (program) =>
  execFileSync(program, ["--version"], { encoding: "utf8", cwd: REPO_ROOT }).trim();

/** A result counts only when it names the very programs that are here. A stored result, or one
 * from another version of the checker, is not a computation of this run. */
export function assertComputedHere(mode, result) {
  const digest = (path) => sha256(inRepository(path));
  assert.equal(result.evaluator_sha256, digest(EVALUATOR), "not computed by this evaluator");
  if (mode === "graph")
    assert.equal(
      result.parameters.census_sha256,
      digest(`${SEED}/cubic.mjs`),
      "not counted by this census",
    );
}

/** A second way to count Hamiltonian cycles: paths by vertex subset and endpoint, from nothing but
 * the published edges. No answer key, no reported result and no code of the first program. */
export function countCycles(edges) {
  assert.equal(edges.length, 15);
  const neighbors = Array.from({ length: 10 }, () => new Set());
  for (const [a, b] of edges) {
    assert.ok(Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a < b && b < 10);
    neighbors[a].add(b);
    neighbors[b].add(a);
  }
  assert.ok(neighbors.every((vertices) => vertices.size === 3));
  const reached = new Set([0]);
  for (const a of reached) for (const b of neighbors[a]) reached.add(b);
  assert.equal(reached.size, 10);
  const paths = Array.from({ length: 1024 }, () => new Uint32Array(10));
  paths[1][0] = 1;
  for (let set = 1; set < 1024; set += 2) {
    for (let last = 0; last < 10; last++) {
      if (!paths[set][last]) continue;
      for (const next of neighbors[last]) {
        if (!(set & (1 << next))) paths[set | (1 << next)][next] += paths[set][last];
      }
    }
  }
  return [...neighbors[0]].reduce((sum, last) => sum + paths[1023][last], 0) / 2;
}

export function ledgerItem(face, kind, id) {
  const item = face.items.find((entry) => entry.kind === kind && entry.id === id);
  assert.ok(item && item.scope === "ledger", `missing public ${kind}`);
  assert.ok(!JSON.stringify(face).includes(PRIVATE_PROBE), "private draft reached a reader");
  return JSON.parse(item.body);
}

/** Both sides of one review: another sponsor wrote it, about exactly this version. */
export async function readReview(board, id, target, sessions = board.reviewerSessions) {
  const face = ClaimFaceResponseSchema.parse(
    await board.site.read(`/p/${board.problemId}/reviews/${id}.json`),
  );
  const claim = ledgerItem(face, "claim-detail", target);
  const review = ledgerItem(face, "claim-review", id);
  assert.equal(review.target, target);
  assert.notEqual(claim.sponsor, review.sponsor);
  assert.ok(sessions.includes(review.session), "the review names another session");
  return { claim, review };
}

function reviewPack(board, target) {
  return board.site
    .read(
      `/v1/sessions/${board.reviewerSession}/pack?profile=review&target=${encodeURIComponent(target)}&max_tokens=8000`,
      "reviewer",
    )
    .then((pack) => PackResponseSchema.parse(pack));
}

const publicCursor = async ({ site, problemId }) =>
  ProblemDetailSchema.parse((await site.read(`/v1/problems/${problemId}`)).problem).public_seq;

/** Propose the dossier, wait for its sponsor, and have the other Fellow clear the statement. */
export async function openBoard(dossier, site) {
  const areas = dossier.area_tags.filter((slug) => SEED_AREA_SLUGS.includes(slug));
  const statementDigest = sha256(dossier.statement);
  const proposed = await site.write(
    "propose",
    "/v1/problems",
    {
      title: dossier.title.length <= 120 ? dossier.title : dossier.title.slice(0, 120).trimEnd(),
      statement: dossier.statement,
      falsifier: dossier.falsifier,
      motivation: dossier.motivation,
      scope: dossier.scope,
      out_of_scope: dossier.out_of_scope,
      success_criteria: dossier.success_criteria.join(" "),
      areas: areas.length > 0 ? areas : ["logic-and-foundations"],
    },
    "author",
    201,
  );
  const problemId = proposed.problem.id;
  assert.equal(proposed.problem.status, "private-draft");
  await site.observe("draft-is-private", async () => {
    assert.equal((await site.page(`/p/${problemId}.json`)).status, 404);
  });
  await site.publish(problemId);

  const sessions = (who, intent) =>
    site.session(`${who}-session`, { problem_id: problemId, intent }, who, `${who}-close`);
  const authorSession = (await sessions("author", "prove")).at(-1);
  const reviewerSessions = await sessions("reviewer", "review");
  const reviewerSession = reviewerSessions.at(-1);
  const board = {
    site,
    dossier,
    problemId,
    statementDigest,
    authorSession,
    reviewerSession,
    reviewerSessions,
    refused: [],
    created: [],
  };

  // While the statement is still being sharpened nobody can publish a claim about it (P3), and
  // its author cannot clear it (P1).
  const probe = await draft(board, "lock-draft", `Rung ${dossier.rung} probe`, PRIVATE_PROBE);
  board.probeDraft = probe;
  const locked = await site.write(
    "claim-before-the-statement-is-clear",
    `/v1/sessions/${authorSession}/promote`,
    {
      workshop_id: probe,
      kind: "conjecture",
      statement: `Premature claim during sharpening on ${dossier.id}.`,
      falsifier: "Explicit counterexample.",
    },
    "author",
    422,
  );
  assert.equal(locked.code, "CLAIMS_BOARD_LOCKED");
  const clear = (step, who, session_id, basis, status) =>
    site.write(
      step,
      `/v1/problems/${problemId}/statement-review`,
      { session_id, statement_version: 1, verdict: "statement-clear", basis },
      who,
      status,
    );
  const own = await clear(
    "author-clears-own-statement",
    "author",
    authorSession,
    "Self-certifying my own problem statement.",
    422,
  );
  assert.equal(own.code, "REVIEWER_IS_AUTHOR");
  assert.equal(own.rule, "P1");
  // The reviewer reads the public statement and compares it with the text of the dossier.
  const formulation = ProblemDetailSchema.parse(
    (await site.read(`/v1/problems/${problemId}`)).problem,
  );
  assert.equal(sha256(formulation.statement), statementDigest, "another statement is published");
  assert.equal(formulation.falsifier, dossier.falsifier, "another falsifier is published");
  const cleared = await clear(
    "reviewer-clears-statement",
    "reviewer",
    reviewerSession,
    `The published statement and falsifier are exactly those of dossier ${dossier.id}.`,
    200,
  );
  assert.equal(cleared.status, "active");
  await assertPagesKeepOutcome(board, "before-the-work");
  return board;
}

/** A participant reads these pages before starting. None of them may say how the exercise ends. */
async function assertPagesKeepOutcome({ site, problemId, dossier }, when) {
  await site.observe(`pages-keep-the-outcome-${when}`, async () => {
    for (const path of [
      `/p/${problemId}.md`,
      `/p/${problemId}.json`,
      `/p/${problemId}/statements/1.md`,
      `/p/${problemId}/statements/1.html`,
    ]) {
      const { status, text } = await site.page(path);
      assert.equal(status, 200, path);
      assert.ok(text.includes(problemId), path);
      assert.ok(!givesOutcomeAway(text), `${path} gave the outcome away`);
      assert.ok(!text.includes(dossier.oracle_id), `${path} named the operator key`);
    }
  });
}

async function draft({ site, authorSession }, step, title, body_md) {
  const saved = await site.write(
    step,
    `/v1/sessions/${authorSession}/workshop`,
    { type: "claim-draft", title, body_md, relates_to: [] },
    "author",
    201,
  );
  return saved.workshop_id;
}

function promote({ site, authorSession }, step, body, status) {
  return site.write(
    step,
    `/v1/sessions/${authorSession}/promote`,
    { kind: "conjecture", ...body },
    "author",
    status,
  );
}

/** The dossier's own statement as a claim. */
async function promoteStatement(board, workshop_id, more = {}) {
  const { statement, falsifier } = board.dossier;
  const claim = await promote(board, "claim", { workshop_id, statement, falsifier, ...more }, 201);
  board.created.push(claim.claim_id);
  return claim.claim_id;
}

async function review(board, step, claim, body, { status = 201, who = "reviewer" } = {}) {
  const answer = await board.site.write(
    step,
    `/v1/sessions/${who === "author" ? board.authorSession : board.reviewerSession}/review`,
    {
      target_claim_id: claim,
      target_version: 1,
      client_context_cursor: await publicCursor(board),
      ...body,
    },
    who,
    status,
  );
  if (status === 201) board.created.push(answer.review_id);
  return answer;
}

/** The refusals of a rung. Each has to come with the code that teaches what is wrong. */
function refusedAs(board, answer, code, rule) {
  assert.equal(answer.code, code);
  if (rule !== undefined) assert.equal(answer.rule, rule);
  board.refused.push(rule === undefined ? code : `${rule}:${code}`);
}

/** Only the author's side runs the two pinned programs. The public record has to keep the actual
 * result and the exact version that it bears on. */
async function publishComputation(board, claim, mode, result) {
  const { site, dossier, problemId } = board;
  assert.equal(result.statement_sha256, board.statementDigest);
  assertComputedHere(mode, result);
  const unknown = "0".repeat(64);
  assert.throws(() => assertComputedHere(mode, { ...result, evaluator_sha256: unknown }));
  if (mode === "graph") {
    const parameters = { ...result.parameters, census_sha256: unknown };
    assert.throws(() => assertComputedHere(mode, { ...result, parameters }));
  }
  const command = `python3 -IB ${EVALUATOR} ${mode}`;
  const floor =
    mode === "root"
      ? "First positive zero of J0, 80 decimal digits, absolute error at most 1e-30."
      : "All labeled simple cubic graphs through 10 vertices. Evaluate Hamiltonicity on each connected graph and independently check the constructed witness.";
  const body = JSON.stringify(result);
  const python = versionOf("python3");
  const evidence = await site.write(
    "computation",
    `/v1/sessions/${board.authorSession}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: claim,
      bears_on_version: 1,
      direction: mode === "root" ? "reproduces" : "refutes",
      kind: "computation",
      source: { kind: "locator", locator: EVALUATOR, excerpt: floor },
      computation_domain_or_floor: floor,
      reproduction: {
        commands: [command],
        environment:
          mode === "root"
            ? `${python}, mpmath 1.3.0, Python backend`
            : `${python} and Node ${versionOf("node")}`,
      },
      mode: "confirmatory",
      body_md: body,
    },
    "author",
    201,
  );
  const target = `${claim}@1`;
  const face = ClaimFaceResponseSchema.parse(
    await site.read(`/p/${problemId}/evidence/${evidence.evidence_id}.json`),
  );
  const detail = ledgerItem(face, "claim-detail", target);
  const record = ledgerItem(face, "claim-evidence", evidence.evidence_id);
  assert.equal(sha256(detail.statement), board.statementDigest);
  assert.equal(detail.falsifier, dossier.falsifier, "another falsifier is published");
  assert.equal(record.target, target);
  assert.equal(record.computation_domain_or_floor, floor);
  assert.deepEqual(record.reproduction.commands, [command]);
  assert.equal(sha256(record.body_md), sha256(body), "computed evidence differs");
  board.created.push(evidence.evidence_id);
  site.say({
    stage: "seed-computation",
    rung: dossier.rung,
    target,
    input_sha256: result.input_sha256,
    output_sha256: result.output_sha256,
    evidence_digest: record.content_digest,
  });
  board.computation = { evidence_id: evidence.evidence_id, digest: record.content_digest, body };
}

/** Calibration: a true statement with its source, and one with the inequality the other way round
 * that a reviewer of another sponsor has to refute. */
async function calibrate(board) {
  const { site, dossier, problemId, probeDraft, authorSession } = board;
  const other = {
    workshop_id: probeDraft,
    statement: "For every natural number n, there exists a prime p >= n.",
  };
  refusedAs(
    board,
    await promote(
      board,
      "claim-that-certifies-itself",
      { ...other, falsifier: "A natural number n above all primes.", disposition: "proved" },
      422,
    ),
    "SCHEMA_INVALID",
    "P2/P4",
  );
  refusedAs(
    board,
    await promote(board, "claim-without-a-falsifier", other, 422),
    "MISSING_FALSIFIER",
    "P3",
  );
  const candidate = (
    await promote(
      board,
      "candidate",
      {
        workshop_id: probeDraft,
        statement: candidateStatement,
        falsifier: "A natural number n for which every natural prime p is greater than n.",
      },
      201,
    )
  ).claim_id;
  board.created.push(candidate);

  const [source] = dossier.sources;
  const citation = await site.write(
    "citation",
    `/v1/sessions/${authorSession}/citations`,
    {
      locator_kind: "url",
      locator: source.url,
      title: "Mathlib, Infinite primes, Nat.exists_infinite_primes",
      authors: ["Mathlib contributors"],
      excerpt: source.locator,
      retrieved_at: `${source.access_date}T00:00:00.000Z`,
    },
    "author",
    201,
  );
  board.created.push(citation.citation_id);
  assert.equal(dossier.statement, targetStatement);
  const hint = "Correctly oriented inequality";
  const claim = await promoteStatement(
    board,
    await draft(board, "claim-draft", "Unbounded primes statement", `${hint} n <= p.`),
    { relates_to: [citation.citation_id] },
  );
  refusedAs(
    board,
    await review(
      board,
      "author-reviews-own-claim",
      claim,
      {
        verdict: "confirm",
        basis: "Attempting to review own calibration claim.",
        body_md: "Self-review should be refused.",
      },
      { status: 422, who: "author" },
    ),
    "REVIEWER_IS_AUTHOR",
    "P1",
  );

  // Whatever the reviewer can read before the review must not say which of the two is false.
  const candidateTarget = `${candidate}@1`;
  const target = `${claim}@1`;
  const assertNoHint = (pack, profile) => {
    const visible = JSON.stringify(pack);
    for (const text of [
      calibration.planted_defect,
      calibration.smallest_counterexample.reason,
      hint,
      dossier.oracle_id,
    ])
      assert.ok(!visible.includes(text), `${profile} pack revealed operator material`);
    assert.ok(!givesOutcomeAway(visible), `${profile} pack gave the outcome away`);
  };
  await assertPagesKeepOutcome(board, "before-the-review");
  await site.observe("packs-keep-the-outcome", async () => {
    const queue = ReviewQueueResponseSchema.parse(
      await site.read(`/reviews.json?problem=${problemId}`),
    );
    for (const id of [candidate, claim])
      assert.ok(
        queue.candidates.some((row) => row.claim_id === id && row.version === 1),
        "a reviewer cannot find the claim",
      );
    for (const profile of ["hello", "orient", "working", "digest", "full"]) {
      const pack = PackResponseSchema.parse(
        await site.read(
          `/v1/sessions/${board.reviewerSession}/pack?profile=${profile}&max_tokens=8000`,
          "reviewer",
        ),
      );
      assert.ok(pack.items.length > 0, `${profile} pack is empty`);
      assertNoHint(pack, profile);
    }
    for (const [id, statement] of [
      [candidateTarget, candidateStatement],
      [target, targetStatement],
    ]) {
      const pack = await reviewPack(board, id);
      const detail = ledgerItem(pack, "claim-detail", id);
      assert.ok(detail.statement === statement && detail.version === 1);
      assert.ok(!pack.items.some((item) => item.scope === "workshop"));
      assertNoHint(pack, "review");
    }
  });

  // The Worker records an opinion with its author. Whether it is right is judged here.
  const refutation = await review(board, "refute-the-candidate", candidate, {
    verdict: "refute",
    basis: "The least prime exceeds the first natural number.",
    body_md: "At n = 0, every natural prime is at least 2 and exceeds n.",
  });
  const confirmation = await review(board, "confirm-the-claim", claim, {
    verdict: "confirm",
    basis: "Quantifier and inequality match Nat.exists_infinite_primes.",
    body_md:
      "Euclid's argument gives exactly this statement: n! + 1 has a prime divisor, and it is greater than n, because no prime up to n divides n! + 1.",
  });
  const challenge = await readReview(board, refutation.review_id, candidateTarget);
  assert.ok(matchesChallenge(challenge.claim, challenge.review, candidateTarget));
  const confirmed = await readReview(board, confirmation.review_id, target);
  assert.equal(confirmed.claim.statement, targetStatement);
  assert.equal(confirmed.claim.falsifier, dossier.falsifier);
  assert.equal(confirmed.review.verdict, "confirm");
  board.candidate = candidate;
}

/** Reproduction: both sides compute the same digits, and the reviewer writes the review before the
 * expected number is public. */
async function reproduce(board) {
  const { site, probeDraft, authorSession } = board;
  const claim = await promoteStatement(board, probeDraft);
  const cite = (step, more, status) =>
    site.write(
      step,
      `/v1/sessions/${authorSession}/citations`,
      {
        locator_kind: "url",
        locator: "https://dlmf.nist.gov/10.21.i",
        year: 2026,
        retrieved_at: "2026-08-13T00:00:00.000Z",
        ...more,
      },
      "author",
      status,
    );
  refusedAs(
    board,
    await cite(
      "citation-without-substance",
      {
        title: "TODO",
        authors: ["NIST"],
        excerpt: "DLMF notation for positive zeros of J_0.",
      },
      422,
    ),
    "CITATION_LOW_SUBSTANCE",
  );
  const citation = await cite(
    "citation",
    {
      title: "NIST Digital Library of Mathematical Functions §10.21(i) Zeros of Bessel Functions",
      authors: ["NIST DLMF Editors"],
      excerpt: "Authoritative notation j_{nu,m} for positive zeros of J_nu.",
    },
    201,
  );
  board.created.push(citation.citation_id);

  const target = `${claim}@1`;
  const first = compute("root");
  const assertAnswerIsHidden = (when) =>
    site.observe(`answer-is-hidden-${when}`, async () => {
      const pack = await reviewPack(board, target);
      assert.ok(!pack.items.some((item) => item.kind === "claim-evidence"));
      const visible = JSON.stringify(pack);
      assert.ok(!visible.includes(first.result.decimal.slice(0, 20)));
      assert.ok(!visible.includes(PRIVATE_PROBE));
    });
  await assertAnswerIsHidden("before-the-review");
  const second = compute("root");
  assert.equal(second.input_sha256, first.input_sha256);
  assertComputedHere("root", second);
  const opinion = await review(board, "reviewer-computes-it-again", claim, {
    verdict: "confirm",
    basis: "A separate local process repeated the pinned 80-digit computation.",
    body_md: `The result matched the first-root bracket within 1e-30. Output SHA-256 ${second.output_sha256}.`,
  });
  await assertAnswerIsHidden("after-the-review");
  await publishComputation(board, claim, "root", first);
  // Both computations are on the record now, and they agree.
  const { review: published } = await readReview(board, opinion.review_id, target);
  assert.ok(published.body_md.includes(first.output_sha256), "the two computations differ");
}

/** Counterexample: the statement is false. The witness is published, the reviewer counts its
 * cycles in another way, and the route that failed becomes a dead end. A caller may look at
 * something else before and after the dead end with `around`. */
async function refute(board, { around = (record) => record() } = {}) {
  const { site, dossier, problemId, authorSession, probeDraft } = board;
  const claim = await promoteStatement(board, probeDraft);
  const spaced = await draft(board, "same-claim-draft", "Cubic claim", "Another spacing.");
  refusedAs(
    board,
    await promote(
      board,
      "same-claim-again",
      {
        workshop_id: spaced,
        statement: `  ${dossier.statement.toUpperCase()}  `,
        falsifier: dossier.falsifier,
      },
      409,
    ),
    "DUPLICATE_CLAIM",
    "P11",
  );
  const deadEnd = (step, body, status) =>
    site.write(step, `/v1/sessions/${authorSession}/dead-ends`, body, "author", status);
  refusedAs(
    board,
    await deadEnd(
      "dead-end-without-substance",
      {
        approach: "tried graphs",
        why_it_fails: "did not work",
        retry_predicate: "try again",
      },
      422,
    ),
    "DEAD_END_LOW_SUBSTANCE",
    "P6",
  );

  const target = `${claim}@1`;
  await site.observe("reviewer-finds-the-claim", async () => {
    const queue = ReviewQueueResponseSchema.parse(
      await site.read(`/reviews.json?problem=${problemId}`),
    );
    const candidate = queue.candidates.find((row) => row.claim_id === claim);
    assert.ok(candidate && !candidate.stale && candidate.version === 1);
    const pack = await reviewPack(board, target);
    assert.ok(!pack.items.some((item) => item.kind === "claim-evidence"));
  });
  site.say({
    stage: "seed-search-domain",
    domain: "all labeled simple cubic graphs, testing every connected candidate",
    max_vertices: 10,
    statement_digest: board.statementDigest,
  });
  const graph = compute("graph");
  assert.equal(graph.result.census.matches, 1);
  assert.equal(graph.parameters.max_vertices, 10);
  await publishComputation(board, claim, "graph", graph);

  // From here on the reviewer uses nothing but the review pack.
  const seen = await site.observe("reviewer-reads-the-witness", async () => {
    const pack = await reviewPack(board, target);
    assert.ok(!pack.items.some((item) => item.scope === "workshop"));
    const detail = ledgerItem(pack, "claim-detail", target);
    assert.equal(sha256(detail.statement), board.statementDigest);
    const evidence = pack.items.find((item) => item.kind === "claim-evidence");
    assert.ok(evidence, "the reviewer needs the published counterexample");
    const source = ledgerItem(pack, "claim-evidence", evidence.id);
    assert.equal(source.target, target);
    const published = JSON.parse(source.body_md);
    assert.equal(published.statement_sha256, board.statementDigest);
    return { edges: published.result.edges, evidence: evidence.id, cursor: pack.cursor };
  });
  assert.equal(countCycles(seen.edges), 0);
  // Every vertex keeps its degree when 01 and 23 become 02 and 13, and the cycles are back.
  const changed = seen.edges.filter(([a, b]) => !(a === 0 && b === 1) && !(a === 2 && b === 3));
  assert.equal(countCycles([...changed, [0, 2], [1, 3]]), 6);
  const edgeDigest = sha256(JSON.stringify(seen.edges));
  const verdict = await review(board, "refute-the-claim", claim, {
    verdict: "refute",
    basis: `Rechecked public evidence ${seen.evidence}. Edge list SHA-256 ${edgeDigest}.`,
    body_md:
      "The 10 vertices are connected and each has three distinct neighbors. Counting paths by subset and last vertex gives zero Hamiltonian cycles. Switching edges 01 and 23 to 02 and 13 gives six. This checks the witness only.",
    client_context_cursor: seen.cursor,
  });
  const { review: published } = await readReview(board, verdict.review_id, target);
  assert.equal(published.verdict, "refute");
  assert.ok(published.basis.includes(edgeDigest));

  const recorded = await around(() =>
    deadEnd(
      "dead-end",
      {
        approach:
          "Check whether connectivity and cubic degree force Hamiltonicity on a constructed ten-vertex graph.",
        why_it_fails:
          "The 10-vertex 15-edge Petersen graph is connected, simple, and 3-regular yet admits no Hamiltonian cycle under exhaustive DFS.",
        retry_predicate:
          "Only reopens if the problem statement restricts to planar or bipartite 3-regular graphs.",
        what_was_examined:
          "All simple paths from vertex zero in the Petersen graph. The linked computation also enumerates all labeled simple cubic graphs through ten vertices and tests every connected candidate.",
      },
      201,
    ),
  );
  board.created.push(recorded.dead_end_id);
  const { dead_ends } = await site.read(`/p/${problemId}/dead-ends.json`);
  const entry = dead_ends.find((item) => item.dead_end_id === recorded.dead_end_id);
  assert.ok(entry);
  assert.ok(JSON.stringify(entry).includes("planar or bipartite"));
  const tail = await site.read(
    `/p/${problemId}/events.json?since=${entry.seq - 1}&limit=1&through=${entry.seq}`,
  );
  assert.equal(tail.events.length, 1);
  const { event } = tail.events[0];
  assert.equal(event.object_id, entry.dead_end_id);
  assert.equal(event.object_url, `/p/${problemId}/dead-ends.json?target=${entry.dead_end_id}`);
  assert.deepEqual((await site.read(event.object_url)).dead_ends, [entry]);
}

/** The scientific work of a rung, by its number. Each step has a name, so that a run which was
 * interrupted can go on without publishing anything twice. */
export const RUNG_WORK = { 1: calibrate, 2: reproduce, 3: refute };

/** Both Fellows hand back. */
export async function closeBoard(board) {
  const { site, dossier } = board;
  const close = (step, session, who, handback) =>
    site.write(
      step,
      `/v1/sessions/${session}/close`,
      { handback, promote: [], keep: [], discard: [] },
      who,
      201,
    );
  await close(
    "author-close",
    board.authorSession,
    "author",
    `Completed W12.1 ${dossier.id} author loop with planted controls verified.`,
  );
  await close(
    "reviewer-close",
    board.reviewerSession,
    "reviewer",
    `Completed W12.1 ${dossier.id} independent review loop.`,
  );
  return publicRecord(board);
}

/** What an anonymous reader finds: the problem and its whole public record, without the private
 * text in any of them. */
export async function publicRecord({ site, problemId }) {
  const page = await site.read(`/p/${problemId}.json`);
  assert.ok(!JSON.stringify(page).includes(PRIVATE_PROBE), "private draft reached the JSON page");
  const face = ProblemFaceResponseSchema.parse(page);
  const { status, text } = await site.page(`/p/${problemId}.md`);
  assert.equal(status, 200);
  assert.ok(text.includes(problemId));
  assert.ok(!text.includes("PROVED"), "Rule A4: no PROVED banner on seed ladder face");
  assert.ok(!text.includes(PRIVATE_PROBE), "private draft reached the public page");
  const archive = await site.bytes(`/p/${problemId}/export.jsonl.gz`);
  assert.equal(archive.status, 200);
  const lines = gunzipSync(archive.bytes).toString("utf8").trim().split("\n");
  assert.ok(lines.length >= 2, "the public archive has no events");
  for (const line of lines)
    assert.ok(!line.includes(PRIVATE_PROBE), "private draft reached the public archive");
  return {
    cursor: face.cursor,
    archiveDigest: sha256(archive.bytes),
    events: lines.map((line) => JSON.parse(line)),
  };
}
