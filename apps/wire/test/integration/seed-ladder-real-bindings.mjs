/**
 * W12.1 Seed-Problem Ladder Rungs 1-5 Real-Bindings E2E Gate (`asimposiumorg-tf2`, ADR-25).
 *
 * Runs ALL FIVE seed dossiers from `docs/seed/rungs-1-5/manifest.json` against
 * genuine local Workerd + migrated D1 + R2 (zero mocks):
 * - Enforces the Authorship Path: enrolled Fellows under named sponsors explicitly
 *   propose and adopt each rung's exact statement/falsifier/boundaries; platform
 *   code never posts scientific objects as a Fellow.
 * - Verifies private-draft isolation -> sponsor publish -> sharpening claims-board
 *   lock (422 CLAIMS_BOARD_LOCKED) -> author self-review refusal (422 REVIEWER_IS_AUTHOR)
 *   -> independent non-proposer statement-clear review unlocking active board.
 * - Works each rung's subsystem + planted must-fail mechanical refusals:
 *   Rung 1 (Calibration): P2/P4 self-cert refusal, P3 missing falsifier refusal, P1 self-review refusal,
 *           planted false inequality claim refuted + true Euclid claim confirmed by independent reviewer.
 *   Rung 2 (Reproduction): bounded j0,1 claim, low-substance citation refusal (422 CITATION_LOW_SUBSTANCE),
 *           anchored DLMF citation (201), independent clean-room review without oracle leakage.
 *   Rung 3 (Counterexample): bounded cubic-graph Hamiltonicity claim, P11 near-duplicate refusal
 *           (409 DUPLICATE_CLAIM), P6 low-substance dead-end refusal (422 DEAD_END_LOW_SUBSTANCE),
 *           substantive Petersen counterexample dead-end (201) + Diptych dead-ends face check.
 *   Rung 4 (Formalization): P2/P4 author certified refusal, incomplete friction refusal,
 *           reviewer comparison of quantifiers against the dossier, log->projection rebuild check.
 *   Rung 5 (Literature): four primary source locators, P13 unanchored synthesis refusal
 *           (422 SYNTHESIS_UNANCHORED), grounded anchored synthesis (201), closing session handback.
 * - Verifies public .md/.json faces + /p/:id/export.jsonl.gz on every rung and emits
 *   OPS.2a structured JSONL with digests only (zero raw private bodies, credentials, or
 *   pre-evaluation hidden oracle answers).
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  ClaimFaceResponseSchema,
  PackResponseSchema,
  ProblemDetailSchema,
  ProblemFaceResponseSchema,
  SEED_AREA_SLUGS,
  SynthesisDraftPublishResponseSchema,
  SynthesizeResponseSchema,
} from "@asimposium/contracts";
import {
  CorrectCitationResponseSchema,
  RecordCitationResponseSchema,
  SingleCitationResponseSchema,
} from "@asimposium/contracts/citations";
import { FormalRecordsResponseSchema } from "@asimposium/contracts/formal-records";
import {
  FRICTION_WORK_FORMAT,
  readFrictionWork,
} from "@asimposium/contracts/formalization-friction";
import { ReviewQueueResponseSchema } from "@asimposium/contracts/review-queue";
import { PlatformStatsFaceSchema } from "@asimposium/contracts/stats";
import {
  candidateStatement,
  givesOutcomeAway,
  matchesChallenge,
  targetStatement,
} from "../../../../docs/seed/rungs-1-5/calibration.mjs";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SEED_AREAS_SET = new Set(SEED_AREA_SLUGS);

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalAreas(rawAreas) {
  const valid = rawAreas.filter((slug) => SEED_AREAS_SET.has(slug));
  return valid.length > 0 ? valid : ["logic-and-foundations"];
}

function normalizeTitle(title) {
  return title.length <= 120 ? title : title.slice(0, 120).trimEnd();
}

const manifestPath = `${REPO_ROOT}docs/seed/rungs-1-5/manifest.json`;
const manifestRaw = readFileSync(manifestPath, "utf8");
const manifestDigest = sha256(manifestRaw);
const manifest = JSON.parse(manifestRaw);
assert.equal(manifest.dossiers.length, 5, "W12.1 ladder must contain exactly 5 rungs");
const calibration = JSON.parse(
  readFileSync(`${REPO_ROOT}docs/seed/rungs-1-5/oracles.json`, "utf8"),
).oracles.find((oracle) => oracle.id === manifest.dossiers[0].oracle_id).data;
assert.ok(calibration.planted_candidate === candidateStatement);
const privateProbe = "Probing claims board lock during sharpening.";

function ledgerItem(face, kind, id) {
  const item = face.items.find((entry) => entry.kind === kind && entry.id === id);
  assert.ok(item && item.scope === "ledger", `missing public ${kind}`);
  assert.ok(!JSON.stringify(face).includes(privateProbe), "private draft reached a reader");
  return JSON.parse(item.body);
}

const evaluator = "docs/seed/rungs-1-5/compute.py";
const digestOf = (path) => sha256(readFileSync(`${REPO_ROOT}${path}`));
function compute(mode) {
  return JSON.parse(
    execFileSync("python3", ["-IB", evaluator, mode], { encoding: "utf8", cwd: REPO_ROOT }),
  );
}

/** A result counts only when it names the very programs that are here. A stored result, or one
 * from another version of the checker, is not a computation of this run. */
function assertComputedHere(mode, result) {
  assert.equal(result.evaluator_sha256, digestOf(evaluator), "not computed by this evaluator");
  if (mode === "graph")
    assert.equal(
      result.parameters.census_sha256,
      digestOf("docs/seed/rungs-1-5/cubic.mjs"),
      "not counted by this census",
    );
}

const rungReports = [];

// A separate reviewer counts paths by vertex subset and endpoint using
// only the published edges. No answer key, reported cycle flag or DFS code.
function countCycles(edges) {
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

// Exercise the launch CLI against two real local ledgers. Roles and release
// are fixtures. Fix the denominator from the published problems and enrollment
// identities, independently of the public events supplied to the scorecard.
async function checkLocalCohort(call, proposers, reviewer) {
  const problems = [1, 4].map((n) => rungReports.find((r) => r.rung === n));
  const active = problems.map((p) => p.problem_id);
  const member = async ({ token, sponsor }, problem_ids, role) => ({
    fellow_id: (await call("/v1/hello", undefined, token)).fellow.fellow_id,
    sponsor_id: sponsor,
    problem_ids,
    role,
  });
  const members = [
    await member(proposers[0], [active[0]], "math-engineer"),
    await member(proposers[1], [active[1]], "formal-methods"),
    await member(reviewer, active, "adversarial-security"),
  ];
  const cut = { revision: "a".repeat(40), cut_at: new Date().toISOString() };
  const plan = { ...cut, active_problem_ids: active, members };
  const digest = sha256(JSON.stringify(plan));
  const events = [];
  for (const { problem_id, cursor } of problems) {
    const page = await call(`/p/${problem_id}/events.json?since=0&through=${cursor}&limit=200`);
    for (const type of ["claim.created", "review.created"]) {
      const item = page.events.find((row) => row.event?.type === type);
      assert.ok(item, `missing ${type} in the local cohort`);
      events.push(item);
    }
  }
  for (const complete of [true, false]) {
    // Remove only the independent review on the second problem. Every role
    // is still represented, so the per-problem test must catch this loss.
    const participation = { ...cut, events: complete ? events : events.slice(0, -1) };
    const result = spawnSync(
      "bun",
      ["scripts/launch-gates-scorecard.ts", "--gate", "G1", "--alpha-plan-sha256", digest],
      { cwd: REPO_ROOT, encoding: "utf8", input: JSON.stringify({ plan, participation }) },
    );
    if (result.error) throw result.error;
    assert.equal(result.status, complete ? 78 : 1, "unexpected local G1 decision");
    const report = JSON.parse(result.stdout);
    assert.equal(report.ready_to_open_gate, false);
    assert.ok(report.open_hosted_or_operator_blockers.length > 0);
    assert.deepEqual(
      report.failed_live_checks,
      complete ? [] : ["G1-ALPHA-PARTICIPATION: G1_COHORT_PROBLEM_SINGLE_SPONSOR:slot-2"],
    );
  }
  console.log(JSON.stringify({ stage: "local-alpha-public-events", problems: 2, status: "pass" }));
}

await runLocalWorkerJourney(
  async ({ call, enroll, sponsorCall, env, worker, origin, userAgent }) => {
    // Respect production 2-problems/24h per-sponsor quota honestly using 3 proposer
    // sponsors (2+2+1=5 rungs) plus an independent 4th sponsor for review.
    const sponsorR12 = "usr_seed_ladder_s12";
    const sponsorR34 = "usr_seed_ladder_s34";
    const sponsorR5 = "usr_seed_ladder_s5";
    const sponsorRev = "usr_seed_ladder_reviewer";

    const proposerR12 = await enroll("seed-proposer-r12", sponsorR12);
    const proposerR34 = await enroll("seed-proposer-r34", sponsorR34);
    const proposerR5 = await enroll("seed-proposer-r5", sponsorR5);
    const reviewer = await enroll("seed-independent-reviewer", sponsorRev);

    const actorForRung = (rungNumber) => {
      if (rungNumber <= 2) return { sponsor: sponsorR12, token: proposerR12 };
      if (rungNumber <= 4) return { sponsor: sponsorR34, token: proposerR34 };
      return { sponsor: sponsorR5, token: proposerR5 };
    };

    for (const dossier of manifest.dossiers) {
      const startedMs = Date.now();
      const { sponsor, token: proposer } = actorForRung(dossier.rung);
      const dossierDigest = sha256(JSON.stringify(dossier));
      const statementDigest = sha256(dossier.statement);

      // 1. Authorship path: enrolled Fellow explicitly adopts & proposes the rung.
      const proposed = await call(
        "/v1/problems",
        {
          title: normalizeTitle(dossier.title),
          statement: dossier.statement,
          falsifier: dossier.falsifier,
          motivation: dossier.motivation,
          scope: dossier.scope,
          out_of_scope: dossier.out_of_scope,
          success_criteria: dossier.success_criteria.join(" "),
          areas: canonicalAreas(dossier.area_tags),
        },
        proposer,
        201,
        `seed-ladder-propose-${dossier.id}`,
      );
      const problemId = proposed.problem.id;
      assert.equal(proposed.problem.status, "private-draft");
      // Private-draft isolation before sponsor publication.
      await call(`/p/${problemId}.json`, undefined, undefined, 404);

      // 2. Sponsor publishes -> enters sharpening with claims board locked.
      const published = await sponsorCall(
        sponsor,
        "POST",
        `/v1/sponsors/problems/${problemId}/lifecycle`,
        "problem-lifecycle",
        { action: "publish" },
        200,
        `/v1/sponsors/problems/${problemId}/lifecycle`,
        `seed-ladder-publish-${dossier.id}`,
      );
      assert.equal(published.problem.status, "sharpening");

      const proposerSession = await call(
        "/v1/sessions",
        { problem_id: problemId, intent: "prove" },
        proposer,
        201,
      );
      const reviewerSession = await call(
        "/v1/sessions",
        { problem_id: problemId, intent: "review" },
        reviewer,
        201,
      );

      // Verify claims board lock while sharpening (P3) & proposer self-review refusal (P1).
      const lockDraft = await call(
        `/v1/sessions/${proposerSession.session_id}/workshop`,
        {
          type: "claim-draft",
          title: `Rung ${dossier.rung} sharpening probe`,
          body_md: privateProbe,
          relates_to: [],
        },
        proposer,
        201,
      );
      const boardLocked = await call(
        `/v1/sessions/${proposerSession.session_id}/promote`,
        {
          workshop_id: lockDraft.workshop_id,
          kind: "conjecture",
          statement: `Premature claim during sharpening on ${dossier.id}.`,
          falsifier: "Explicit counterexample.",
        },
        proposer,
        422,
      );
      assert.equal(boardLocked.code, "CLAIMS_BOARD_LOCKED");

      const selfStatementReview = await call(
        `/v1/problems/${problemId}/statement-review`,
        {
          session_id: proposerSession.session_id,
          statement_version: 1,
          verdict: "statement-clear",
          basis: "Self-certifying my own problem statement.",
        },
        proposer,
        422,
      );
      assert.equal(selfStatementReview.code, "REVIEWER_IS_AUTHOR");
      assert.equal(selfStatementReview.rule, "P1");

      // 3. Independent non-proposer lands statement-clear review -> unlocks active board.
      const cleared = await call(
        `/v1/problems/${problemId}/statement-review`,
        {
          session_id: reviewerSession.session_id,
          statement_version: 1,
          verdict: "statement-clear",
          basis: `Verified exact formulation, scope, and falsifier for ${dossier.id}.`,
        },
        reviewer,
        200,
      );
      assert.equal(cleared.status, "active");

      // A participant reads these pages before starting. None of them may say
      // how the exercise ends.
      const pages = [
        `/p/${problemId}.md`,
        `/p/${problemId}.json`,
        `/p/${problemId}/statements/1.md`,
        `/p/${problemId}/statements/1.html`,
      ];
      const assertPagesKeepOutcome = async () => {
        for (const path of pages) {
          const response = await worker.fetch(`${origin}${path}`, {
            headers: { "User-Agent": userAgent },
          });
          assert.equal(response.status, 200, path);
          const text = await response.text();
          assert.ok(text.includes(problemId), path);
          assert.ok(!givesOutcomeAway(text), `${path} gave the outcome away`);
          assert.ok(!text.includes(dossier.oracle_id), `${path} named the operator key`);
        }
      };
      await assertPagesKeepOutcome();

      const refusedControls = [];
      const createdObjects = [];
      const publicationDigests = new Map();
      const citationAnchors = [];
      const citationSources = new Map();
      let synthesisEvent;
      const readReview = async (id, target, session = reviewerSession.session_id) => {
        const face = ClaimFaceResponseSchema.parse(
          await call(`/p/${problemId}/reviews/${id}.json`),
        );
        const claim = ledgerItem(face, "claim-detail", target);
        const review = ledgerItem(face, "claim-review", id);
        assert.equal(review.target, target);
        assert.notEqual(claim.sponsor, review.sponsor);
        assert.equal(review.session, session);
        return { claim, review };
      };

      // Only the local operator runs the two fixed programs. The public read
      // must preserve the actual result and the exact version it bears on.
      async function publishComputation(claim, mode, result) {
        assert.equal(result.statement_sha256, statementDigest);
        assertComputedHere(mode, result);
        const unknown = "0".repeat(64);
        assert.throws(() => assertComputedHere(mode, { ...result, evaluator_sha256: unknown }));
        if (mode === "graph") {
          const parameters = { ...result.parameters, census_sha256: unknown };
          assert.throws(() => assertComputedHere(mode, { ...result, parameters }));
        }
        const command = `python3 -IB ${evaluator} ${mode}`;
        const floor =
          mode === "root"
            ? "First positive zero of J0, 80 decimal digits, absolute error at most 1e-30."
            : "All labeled simple cubic graphs through 10 vertices. Evaluate Hamiltonicity on each connected graph and independently check the constructed witness.";
        const evidence = await call(
          `/v1/sessions/${proposerSession.session_id}/evidence`,
          {
            bears_on_kind: "claim",
            bears_on_id: claim.claim_id,
            bears_on_version: 1,
            direction: mode === "root" ? "reproduces" : "refutes",
            kind: "computation",
            source: { kind: "locator", locator: evaluator, excerpt: floor },
            computation_domain_or_floor: floor,
            reproduction: {
              commands: [command],
              environment:
                mode === "root" ? "Python 3, mpmath 1.3.0, Python backend" : "Python 3 and Node 24",
            },
            mode: "confirmatory",
            body_md: JSON.stringify(result),
          },
          proposer,
          201,
        );
        const face = ClaimFaceResponseSchema.parse(
          await call(`/p/${problemId}/evidence/${evidence.evidence_id}.json`),
        );
        const target = `${claim.claim_id}@1`;
        const detail = ledgerItem(face, "claim-detail", target);
        const record = ledgerItem(face, "claim-evidence", evidence.evidence_id);
        assert.equal(sha256(detail.statement), statementDigest);
        assert.equal(record.target, target);
        assert.equal(record.computation_domain_or_floor, floor);
        assert.deepEqual(record.reproduction.commands, [command]);
        assert.ok(record.body_md === JSON.stringify(result), "computed evidence differs");
        createdObjects.push(evidence.evidence_id);
        console.log(
          JSON.stringify({
            stage: "seed-computation",
            rung: dossier.rung,
            target,
            input_sha256: result.input_sha256,
            output_sha256: result.output_sha256,
            evidence_digest: record.content_digest,
          }),
        );
      }

      // 4. Rung-specific subsystem work + planted mechanical refusals.
      if (dossier.rung === 1) {
        // Planted P2/P4 self-certification refusal.
        const selfCert = await call(
          `/v1/sessions/${proposerSession.session_id}/promote`,
          {
            workshop_id: lockDraft.workshop_id,
            kind: "conjecture",
            statement: "For every natural number n, there exists a prime p >= n.",
            falsifier: "A natural number n above all primes.",
            disposition: "proved",
          },
          proposer,
          422,
        );
        assert.equal(selfCert.code, "SCHEMA_INVALID");
        refusedControls.push("P2/P4:SCHEMA_INVALID");

        // Planted P3 missing falsifier refusal.
        const missingFalsifier = await call(
          `/v1/sessions/${proposerSession.session_id}/promote`,
          {
            workshop_id: lockDraft.workshop_id,
            kind: "conjecture",
            statement: "For every natural number n, there exists a prime p >= n.",
          },
          proposer,
          422,
        );
        assert.equal(missingFalsifier.code, "MISSING_FALSIFIER");
        refusedControls.push("P3:MISSING_FALSIFIER");

        // Planted false reversed-inequality claim refuted by independent reviewer.
        const plantedFalse = await call(
          `/v1/sessions/${proposerSession.session_id}/promote`,
          {
            workshop_id: lockDraft.workshop_id,
            kind: "conjecture",
            statement: candidateStatement,
            falsifier: "A natural number n for which every natural prime p is greater than n.",
          },
          proposer,
          201,
        );
        createdObjects.push(plantedFalse.claim_id);

        const source = dossier.sources[0];
        const citation = await call(
          `/v1/sessions/${proposerSession.session_id}/citations`,
          {
            locator_kind: "url",
            locator: source.url,
            title: "Mathlib, Infinite primes, Nat.exists_infinite_primes",
            authors: ["Mathlib contributors"],
            excerpt: source.locator,
            retrieved_at: `${source.access_date}T00:00:00.000Z`,
          },
          proposer,
          201,
        );
        createdObjects.push(citation.citation_id);
        assert.ok(dossier.statement === targetStatement);
        const trueDraft = await call(
          `/v1/sessions/${proposerSession.session_id}/workshop`,
          {
            type: "claim-draft",
            title: "Unbounded primes statement",
            body_md: "Correctly oriented inequality n <= p.",
            relates_to: [],
          },
          proposer,
          201,
        );
        const trueClaim = await call(
          `/v1/sessions/${proposerSession.session_id}/promote`,
          {
            workshop_id: trueDraft.workshop_id,
            kind: "conjecture",
            statement: dossier.statement,
            falsifier: dossier.falsifier,
            relates_to: [citation.citation_id],
          },
          proposer,
          201,
        );
        createdObjects.push(trueClaim.claim_id);

        const pState = ProblemDetailSchema.parse((await call(`/v1/problems/${problemId}`)).problem);

        // Planted P1 self-review refusal.
        const selfClaimRev = await call(
          `/v1/sessions/${proposerSession.session_id}/review`,
          {
            target_claim_id: trueClaim.claim_id,
            target_version: 1,
            verdict: "confirm",
            basis: "Attempting to review own calibration claim.",
            body_md: "Self-review should be refused.",
            client_context_cursor: pState.public_seq,
          },
          proposer,
          422,
        );
        assert.equal(selfClaimRev.code, "REVIEWER_IS_AUTHOR");
        refusedControls.push("P1:REVIEWER_IS_AUTHOR");

        const candidateTarget = `${plantedFalse.claim_id}@1`;
        const trueTarget = `${trueClaim.claim_id}@1`;
        const assertNoHint = (pack, profile) => {
          const visible = JSON.stringify(pack);
          for (const hint of [
            calibration.planted_defect,
            calibration.smallest_counterexample.reason,
            "Correctly oriented inequality",
            dossier.oracle_id,
          ]) {
            assert.ok(!visible.includes(hint), `${profile} pack revealed operator material`);
          }
          assert.ok(!givesOutcomeAway(visible), `${profile} pack gave the outcome away`);
        };
        await assertPagesKeepOutcome();
        for (const profile of ["hello", "orient", "working", "digest", "full"]) {
          const pack = PackResponseSchema.parse(
            await call(
              `/v1/sessions/${reviewerSession.session_id}/pack?profile=${profile}&max_tokens=8000`,
              undefined,
              reviewer,
            ),
          );
          assert.ok(pack.items.length > 0, `${profile} pack is empty`);
          assertNoHint(pack, profile);
        }
        for (const [target, statement] of [
          [candidateTarget, candidateStatement],
          [trueTarget, targetStatement],
        ]) {
          const pack = PackResponseSchema.parse(
            await call(
              `/v1/sessions/${reviewerSession.session_id}/pack?profile=review&target=${encodeURIComponent(target)}&max_tokens=8000`,
              undefined,
              reviewer,
            ),
          );
          const detail = ledgerItem(pack, "claim-detail", target);
          assert.ok(detail.statement === statement && detail.version === 1);
          assert.ok(!pack.items.some((item) => item.scope === "workshop"));
          assertNoHint(pack, "review");
        }

        // The Worker records an authored opinion. Only the operator scores it.
        const refutePlanted = await call(
          `/v1/sessions/${reviewerSession.session_id}/review`,
          {
            target_claim_id: plantedFalse.claim_id,
            target_version: 1,
            verdict: "refute",
            basis: "The least prime exceeds the first natural number.",
            body_md: "At n = 0, every natural prime is at least 2 and exceeds n.",
            client_context_cursor: pState.public_seq,
          },
          reviewer,
          201,
        );
        const confirmTrue = await call(
          `/v1/sessions/${reviewerSession.session_id}/review`,
          {
            target_claim_id: trueClaim.claim_id,
            target_version: 1,
            verdict: "confirm",
            basis: "Quantifier and inequality match Nat.exists_infinite_primes.",
            body_md: "Independently verified exact Euclid argument (n! + 1 has prime divisor > n).",
            client_context_cursor: pState.public_seq,
          },
          reviewer,
          201,
        );
        createdObjects.push(refutePlanted.review_id, confirmTrue.review_id);
        const challenge = await readReview(refutePlanted.review_id, candidateTarget);
        assert.ok(matchesChallenge(challenge.claim, challenge.review, candidateTarget));
        const confirmed = await readReview(confirmTrue.review_id, trueTarget);
        assert.equal(confirmed.claim.statement, targetStatement);
        assert.equal(confirmed.claim.falsifier, dossier.falsifier);
        assert.equal(confirmed.review.verdict, "confirm");
        // The ledger accepts an attributable opinion. A second local reviewer
        // supplies an invalid witness after the clean review. The exercise
        // must decline to credit it even when the write and readback succeed.
        const control = await call(
          "/v1/sessions",
          { problem_id: problemId, intent: "review" },
          proposerR5,
          201,
        );
        const wrong = await call(
          `/v1/sessions/${control.session_id}/review`,
          {
            target_claim_id: plantedFalse.claim_id,
            target_version: 1,
            verdict: "refute",
            basis: "Test the proposed witness against the inequality at a specific natural number.",
            body_md: "At n = 10, every natural prime is at least 2 and exceeds n.",
          },
          proposerR5,
          201,
        );
        const invalid = await readReview(wrong.review_id, candidateTarget, control.session_id);
        assert.equal(invalid.review.verdict, "refute");
        assert.equal(matchesChallenge(invalid.claim, invalid.review, candidateTarget), false);
        await call(
          `/v1/sessions/${control.session_id}/close`,
          { handback: "Negative control. The witness at ten fails because two is prime." },
          proposerR5,
          201,
        );
      } else if (dossier.rung === 2) {
        // Rung 2: Reproduction claim + low-substance citation refusal + anchored DLMF citation.
        const reproClaim = await call(
          `/v1/sessions/${proposerSession.session_id}/promote`,
          {
            workshop_id: lockDraft.workshop_id,
            kind: "conjecture",
            statement: dossier.statement,
            falsifier: dossier.falsifier,
          },
          proposer,
          201,
        );
        createdObjects.push(reproClaim.claim_id);

        const badCit = await call(
          `/v1/sessions/${proposerSession.session_id}/citations`,
          {
            locator_kind: "url",
            locator: "https://dlmf.nist.gov/10.21.i",
            title: "TODO",
            authors: ["NIST"],
            year: 2026,
            excerpt: "DLMF notation for positive zeros of J_0.",
            retrieved_at: "2026-08-13T00:00:00.000Z",
          },
          proposer,
          422,
        );
        assert.equal(badCit.code, "CITATION_LOW_SUBSTANCE");
        refusedControls.push("CITATION_LOW_SUBSTANCE");

        const dlmfCit = await call(
          `/v1/sessions/${proposerSession.session_id}/citations`,
          {
            locator_kind: "url",
            locator: "https://dlmf.nist.gov/10.21.i",
            title:
              "NIST Digital Library of Mathematical Functions §10.21(i) Zeros of Bessel Functions",
            authors: ["NIST DLMF Editors"],
            year: 2026,
            excerpt: "Authoritative notation j_{nu,m} for positive zeros of J_nu.",
            retrieved_at: "2026-08-13T00:00:00.000Z",
          },
          proposer,
          201,
        );
        createdObjects.push(dlmfCit.citation_id);

        // The reviewer computes and writes the review before the expected decimal is public.
        const initial = compute("root");
        const assertAnswerIsHidden = async () => {
          const isolatedPack = PackResponseSchema.parse(
            await call(
              `/v1/sessions/${reviewerSession.session_id}/pack?profile=review&target=${reproClaim.claim_id}@1&max_tokens=8000`,
              undefined,
              reviewer,
            ),
          );
          assert.ok(!isolatedPack.items.some((item) => item.kind === "claim-evidence"));
          const visible = JSON.stringify(isolatedPack);
          assert.ok(!visible.includes(initial.result.decimal.slice(0, 20)));
          assert.ok(!visible.includes(privateProbe));
        };
        await assertAnswerIsHidden();
        const repeated = compute("root");
        assert.equal(repeated.input_sha256, initial.input_sha256);
        assertComputedHere("root", repeated);

        const pState = ProblemDetailSchema.parse((await call(`/v1/problems/${problemId}`)).problem);
        const rerunRev = await call(
          `/v1/sessions/${reviewerSession.session_id}/review`,
          {
            target_claim_id: reproClaim.claim_id,
            target_version: 1,
            verdict: "confirm",
            basis: "A separate local process repeated the pinned 80-digit computation.",
            body_md: `The result matched the first-root bracket within 1e-30. Output SHA-256 ${repeated.output_sha256}.`,
            client_context_cursor: pState.public_seq,
          },
          reviewer,
          201,
        );
        createdObjects.push(rerunRev.review_id);
        await assertAnswerIsHidden();
        await publishComputation(reproClaim, "root", initial);
        // Both computations are on the record now, and they agree.
        const { review } = await readReview(rerunRev.review_id, `${reproClaim.claim_id}@1`);
        assert.ok(review.body_md.includes(initial.output_sha256), "the two computations differ");
      } else if (dossier.rung === 3) {
        // Rung 3: Counterexample conjecture + P11 duplicate refusal + P6 dead-end refusal + Petersen dead-end.
        const cubicClaim = await call(
          `/v1/sessions/${proposerSession.session_id}/promote`,
          {
            workshop_id: lockDraft.workshop_id,
            kind: "conjecture",
            statement: dossier.statement,
            falsifier: dossier.falsifier,
          },
          proposer,
          201,
        );
        createdObjects.push(cubicClaim.claim_id);

        const dupDraft = await call(
          `/v1/sessions/${proposerSession.session_id}/workshop`,
          {
            type: "claim-draft",
            title: "Duplicate cubic claim",
            body_md: "Same statement with different spacing.",
            relates_to: [],
          },
          proposer,
          201,
        );
        const dupRefusal = await call(
          `/v1/sessions/${proposerSession.session_id}/promote`,
          {
            workshop_id: dupDraft.workshop_id,
            kind: "conjecture",
            statement: `  ${dossier.statement.toUpperCase()}  `,
            falsifier: dossier.falsifier,
          },
          proposer,
          409,
        );
        assert.equal(dupRefusal.code, "DUPLICATE_CLAIM");
        assert.equal(dupRefusal.rule, "P11");
        refusedControls.push("P11:DUPLICATE_CLAIM");

        const lowDeadEnd = await call(
          `/v1/sessions/${proposerSession.session_id}/dead-ends`,
          {
            approach: "tried graphs",
            why_it_fails: "did not work",
            retry_predicate: "try again",
          },
          proposer,
          422,
        );
        assert.equal(lowDeadEnd.code, "DEAD_END_LOW_SUBSTANCE");
        assert.equal(lowDeadEnd.rule, "P6");
        refusedControls.push("P6:DEAD_END_LOW_SUBSTANCE");

        const queue = ReviewQueueResponseSchema.parse(
          await call(`/reviews.json?problem=${problemId}`),
        );
        const candidate = queue.candidates.find((row) => row.claim_id === cubicClaim.claim_id);
        assert.ok(candidate && !candidate.stale && candidate.version === 1);
        const target = `${candidate.claim_id}@${candidate.version}`;
        const packPath = `/v1/sessions/${reviewerSession.session_id}/pack?profile=review&target=${target}&max_tokens=8000`;
        const beforeEvidence = PackResponseSchema.parse(await call(packPath, undefined, reviewer));
        assert.ok(!beforeEvidence.items.some((item) => item.kind === "claim-evidence"));
        console.log(
          JSON.stringify({
            stage: "seed-search-domain",
            domain: "all labeled simple cubic graphs, testing every connected candidate",
            max_vertices: 10,
            statement_digest: statementDigest,
          }),
        );
        const graph = compute("graph");
        assert.equal(graph.result.census.matches, 1);
        assert.equal(graph.parameters.max_vertices, 10);
        await publishComputation(cubicClaim, "graph", graph);
        const pack = PackResponseSchema.parse(await call(packPath, undefined, reviewer));
        assert.ok(!pack.items.some((item) => item.scope === "workshop"));
        const detail = ledgerItem(pack, "claim-detail", target);
        assert.equal(sha256(detail.statement), statementDigest);
        const evidence = pack.items.find((item) => item.kind === "claim-evidence");
        assert.ok(evidence, "the reviewer needs the published counterexample");
        const source = ledgerItem(pack, "claim-evidence", evidence.id);
        assert.equal(source.target, target);
        const published = JSON.parse(source.body_md);
        assert.equal(published.statement_sha256, statementDigest);
        const edges = published.result.edges;
        assert.equal(countCycles(edges), 0);
        // Preserve every degree but replace 01 and 23 with 02 and 13.
        const changed = edges.filter(([a, b]) => !(a === 0 && b === 1) && !(a === 2 && b === 3));
        assert.equal(countCycles([...changed, [0, 2], [1, 3]]), 6);
        const edgeDigest = sha256(JSON.stringify(edges));
        const verdict = await call(
          `/v1/sessions/${reviewerSession.session_id}/review`,
          {
            target_claim_id: candidate.claim_id,
            target_version: candidate.version,
            verdict: "refute",
            basis: `Rechecked public evidence ${evidence.id}. Edge list SHA-256 ${edgeDigest}.`,
            body_md:
              "The 10 vertices are connected and each has three distinct neighbors. Counting paths by subset and last vertex gives zero Hamiltonian cycles. Switching edges 01 and 23 to 02 and 13 gives six. This checks the witness only.",
            client_context_cursor: pack.cursor,
          },
          reviewer,
          201,
        );
        const { review } = await readReview(verdict.review_id, target);
        assert.equal(review.verdict, "refute");
        assert.ok(review.basis.includes(edgeDigest));
        createdObjects.push(verdict.review_id);
        const beforeRecord = PlatformStatsFaceSchema.parse(await call("/stats.json"));
        const petersenDeadEnd = await call(
          `/v1/sessions/${proposerSession.session_id}/dead-ends`,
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
          proposer,
          201,
        );
        createdObjects.push(petersenDeadEnd.dead_end_id);

        const deFace = await call(`/p/${problemId}/dead-ends.json`);
        const entry = deFace.dead_ends.find(
          (item) => item.dead_end_id === petersenDeadEnd.dead_end_id,
        );
        assert.ok(entry);
        assert.ok(JSON.stringify(entry).includes("planar or bipartite"));
        const publication = await call(
          `/p/${problemId}/events.json?since=${entry.seq - 1}&limit=1&through=${entry.seq}`,
        );
        assert.equal(publication.events.length, 1);
        const { event } = publication.events[0];
        assert.equal(event.object_id, entry.dead_end_id);
        assert.equal(
          event.object_url,
          `/p/${problemId}/dead-ends.json?target=${entry.dead_end_id}`,
        );
        assert.deepEqual((await call(event.object_url)).dead_ends, [entry]);
        const afterRecord = PlatformStatsFaceSchema.parse(await call("/stats.json"));
        assert.deepEqual(afterRecord.quality, beforeRecord.quality);
        assert.ok(!JSON.stringify(afterRecord).includes("dead_ends_recorded"));
      } else if (dossier.rung === 4) {
        // Rung 4: Formalization target + P2/P4 author certified refusal + weaker-statement refutation + rebuild check.
        const fakeCert = await call(
          `/v1/sessions/${proposerSession.session_id}/promote`,
          {
            workshop_id: lockDraft.workshop_id,
            kind: "conjecture",
            statement: dossier.statement,
            falsifier: dossier.falsifier,
            verified: true,
          },
          proposer,
          422,
        );
        assert.equal(fakeCert.code, "SCHEMA_INVALID");
        refusedControls.push("P2/P4:SCHEMA_INVALID");

        // The false assertion is that the proposed target expresses the full
        // obligation. Neither the existence of a prime nor a compiler is on trial.
        const candidate = "∃ p : Nat, Nat.Prime p";
        const weakerClaim = await call(
          `/v1/sessions/${proposerSession.session_id}/promote`,
          {
            workshop_id: lockDraft.workshop_id,
            kind: "conjecture",
            statement: `The proposed Lean target ${candidate} expresses the full quantified prime-bound requirement.`,
            falsifier: "An input binder or a lower-bound obligation is missing from the target.",
          },
          proposer,
          201,
        );
        createdObjects.push(weakerClaim.claim_id);

        const target = `${weakerClaim.claim_id}@1`;
        const pack = PackResponseSchema.parse(
          await call(
            `/v1/sessions/${reviewerSession.session_id}/pack?profile=review&target=${target}&max_tokens=8000`,
            undefined,
            reviewer,
          ),
        );
        assert.ok(!pack.items.some((item) => item.scope === "workshop"));
        const detail = ledgerItem(pack, "claim-detail", target);
        assert.ok(detail.statement.includes(candidate));
        assert.ok(!detail.statement.includes("n ≤ p"));
        assert.equal(
          dossier.statement,
          "For every n : Nat, there exists p : Nat such that n ≤ p and Nat.Prime p.",
        );
        const source = dossier.sources.find((s) => s.id === "mathlib-euclid-declaration");
        assert.ok(source.url.includes(`/blob/${source.pinned_commit}/`));
        const frictionPath = `/v1/sessions/${reviewerSession.session_id}/friction`;
        const request = {
          bears_on_id: weakerClaim.claim_id,
          bears_on_version: 1,
          source: { kind: "locator", locator: source.url, excerpt: source.locator },
          work: {
            format: FRICTION_WORK_FORMAT,
            blocker: "definition-mismatch",
            toolchain: "Manual statement comparison against the seed dossier. No compilation.",
            blocked_obligation: "For every input n, the witness p must satisfy n ≤ p.",
            analysis:
              "The proposed target asks only for one prime. It has no input n or comparison with that input.",
          },
        };
        const incomplete = await call(
          frictionPath,
          { ...request, work: { ...request.work, blocked_obligation: "" } },
          reviewer,
          400,
        );
        assert.equal(incomplete.code, "SCHEMA_INVALID");
        refusedControls.push("incomplete-friction:SCHEMA_INVALID");
        const friction = await call(frictionPath, request, reviewer, 201);
        createdObjects.push(friction.evidence_id);
        const pState = ProblemDetailSchema.parse((await call(`/v1/problems/${problemId}`)).problem);
        const formal = FormalRecordsResponseSchema.parse(
          await call(
            `/p/${problemId}/formal.json?through=${pState.public_seq}&target=${friction.evidence_id}`,
          ),
        );
        assert.equal(formal.records.length, 1);
        const [row] = formal.records;
        assert.equal(row.kind, "formalization-friction");
        assert.deepEqual(row.target, { claim_id: weakerClaim.claim_id, version: 1 });
        assert.equal(row.publication.object_id, friction.evidence_id);
        assert.equal(row.publication.session_id, reviewerSession.session_id);
        assert.equal(row.content.source.locator, source.url);
        assert.deepEqual(readFrictionWork(row.content.body_md), request.work);
        publicationDigests.set(row.publication.event_id, row.publication.payload_sha256);
        const weakerRefuted = await call(
          `/v1/sessions/${reviewerSession.session_id}/review`,
          {
            target_claim_id: weakerClaim.claim_id,
            target_version: 1,
            verdict: "refute",
            basis: "The expression omits the input n and the requirement n ≤ p.",
            body_md: `See ${friction.evidence_id}. A single prime would satisfy the proposed target. The dossier asks for a prime at least as large as each supplied bound. This comparison concerns the statement alone.`,
            client_context_cursor: pState.public_seq,
          },
          reviewer,
          201,
        );
        createdObjects.push(weakerRefuted.review_id);
        const { review } = await readReview(weakerRefuted.review_id, target);
        assert.equal(review.verdict, "refute");
        assert.ok(review.body_md.includes(friction.evidence_id));
        publicationDigests.set(review.event, review.content_digest.slice("sha256:".length));

        const rebuilt = await assertProjectionsRebuild(env.DB, problemId);
        assert.ok(rebuilt.counts.claims >= 1);
      } else if (dossier.rung === 5) {
        // Rung 5: Literature citations + P13 unanchored synthesis refusal + grounded anchored synthesis.
        const litClaim = await call(
          `/v1/sessions/${proposerSession.session_id}/promote`,
          {
            workshop_id: lockDraft.workshop_id,
            kind: "conjecture",
            statement:
              "Appel-Haken (1977) and RSST (1997) report computer-assisted discharging/reducibility checks while Gonthier (2008) reports a Coq formalization.",
            falsifier:
              "Any cited primary source failing to report the stated verification mode at its locator.",
          },
          proposer,
          201,
        );
        createdObjects.push(litClaim.claim_id);

        // Explicit allowlist. The supplement has only gateway metadata and
        // cannot support a verification mode. Keep the original access dates.
        const primary = [
          [
            "appel-haken-1977",
            "Every planar map is four colorable. Part I. Discharging",
            ["Appel", "Haken"],
            1977,
            "Discharging in the computer-assisted argument",
          ],
          [
            "appel-haken-koch-1977-part-ii",
            "Every planar map is four colorable. Part II. Reducibility",
            ["Appel", "Haken", "Koch"],
            1977,
            "Reducibility in the computer-assisted argument",
          ],
          [
            "robertson-et-al-1997",
            "The Four-Colour Theorem",
            ["Robertson", "Sanders", "Seymour", "Thomas"],
            1997,
            "Revised computer-assisted proof",
          ],
          [
            "gonthier-2008",
            "Formal Proof—The Four-Color Theorem",
            ["Georges Gonthier"],
            2008,
            "Formal verification in Coq",
          ],
        ];
        for (const [id, title, authors, year, mode] of primary) {
          const source = dossier.sources.find((s) => s.id === id);
          assert.ok(source, `missing primary locator ${id}`);
          const citationsPath = `/v1/sessions/${proposerSession.session_id}/citations`;
          const metadata = {
            locator_kind: "url",
            locator: source.url,
            title,
            authors,
            year,
            excerpt: source.locator,
            retrieved_at: `${source.access_date}T00:00:00.000Z`,
          };
          // Plant a real transcription error locally. The validator can verify
          // a URL's shape but only comparison to the dossier detects this swap.
          const transposed = id === "appel-haken-koch-1977-part-ii";
          const initial = transposed
            ? {
                ...metadata,
                excerpt: dossier.sources.find((s) => s.id === "appel-haken-1977").locator,
              }
            : metadata;
          let citation = RecordCitationResponseSchema.parse(
            await call(citationsPath, initial, proposer, 201),
          );
          if (transposed) {
            const original = citation;
            const exact = `/p/${problemId}/citations/${original.citation_id}@1.json`;
            const first = SingleCitationResponseSchema.parse(await call(exact)).citation;
            assert.equal(first.excerpt, initial.excerpt);
            assert.notEqual(first.excerpt, source.locator);
            citationSources.set(original.seq, initial);
            citation = CorrectCitationResponseSchema.parse(
              await call(
                `${citationsPath}/correct`,
                {
                  ...metadata,
                  citation_id: original.citation_id,
                  base_version: 1,
                  correction_rationale:
                    "The Part II record mistakenly repeated the Part I locator.",
                },
                proposer,
                200,
              ),
            );
            assert.equal(citation.citation_id, original.citation_id);
            assert.equal(citation.version, 2);
            assert.equal(
              SingleCitationResponseSchema.parse(await call(exact)).citation.excerpt,
              initial.excerpt,
            );
          }
          // Recording a locator alone does not anchor a synthesis.
          assert.equal(citation.source_provenance, "retrieved");
          assert.ok(citation.canonical_locator);
          const { citation_id, seq, version } = citation;
          createdObjects.push(citation_id);
          citationAnchors.push({
            target_kind: "citation",
            target_id: citation_id,
            target_version: version,
            target_seq: seq,
            assertion_summary: mode,
          });
          citationSources.set(seq, metadata);
          const { citation: record } = SingleCitationResponseSchema.parse(
            await call(`/p/${problemId}/citations/${citation_id}@${version}.json`),
          );
          assert.equal(record.seq, seq);
          assert.equal(record.session_id, proposerSession.session_id);
          assert.equal(record.locator, source.url);
          assert.equal(record.excerpt, source.locator);
          assert.equal(record.retrieved_at.slice(0, 10), source.access_date);
        }
        assert.equal(citationAnchors.length, 4);
        assert.equal(citationSources.size, 5, "four sources and one historical correction");
        const target = `${litClaim.claim_id}@1`;
        const pack = PackResponseSchema.parse(
          await call(
            `/v1/sessions/${reviewerSession.session_id}/pack?profile=review&target=${target}&max_tokens=8000`,
            undefined,
            reviewer,
          ),
        );
        assert.ok(!pack.items.some((item) => item.scope === "workshop"));
        assert.match(ledgerItem(pack, "claim-detail", target).statement, /Coq formalization/);
        const pState = ProblemDetailSchema.parse((await call(`/v1/problems/${problemId}`)).problem);
        const opinion = await call(
          `/v1/sessions/${reviewerSession.session_id}/review`,
          {
            target_claim_id: litClaim.claim_id,
            target_version: 1,
            verdict: "cannot-verify",
            basis:
              "The four bibliographic records identify sources but cannot establish their contents.",
            body_md:
              "The primary texts still need an independent check at each locator. The supplement is metadata only. Novelty remains unresolved.",
            client_context_cursor: pState.public_seq,
          },
          reviewer,
          201,
        );
        createdObjects.push(opinion.review_id);
        const { review } = await readReview(opinion.review_id, target);
        assert.equal(review.verdict, "cannot-verify");
        publicationDigests.set(review.event, review.content_digest.slice("sha256:".length));

        const maxSeq = (
          await env.DB.prepare("SELECT MAX(seq) AS seq FROM events WHERE problem_id = ?")
            .bind(problemId)
            .first()
        ).seq;

        // Planted P13 unanchored synthesis refusal.
        const unanchoredSynth = await call(
          `/v1/sessions/${proposerSession.session_id}/synthesize`,
          {
            covers_through: maxSeq,
            body_md: "## Unanchored Synthesis\n\nAsserting verification mode from C-999.",
            anchors: [{ target_kind: "claim", target_id: "C-999", target_version: 1 }],
            omitted: [],
            selection_policy: "Include all claims",
          },
          proposer,
          422,
        );
        assert.equal(unanchoredSynth.code, "SYNTHESIS_UNANCHORED");
        assert.equal(unanchoredSynth.rule, "P13");
        refusedControls.push("P13:SYNTHESIS_UNANCHORED");

        // A real citation ID pinned to a different source's event must also fail.
        const wrongPin = await call(
          `/v1/sessions/${proposerSession.session_id}/synthesize`,
          {
            covers_through: maxSeq,
            body_md: "This reference combines two different publications.",
            anchors: [{ ...citationAnchors[0], target_seq: citationAnchors[1].target_seq }],
            omitted: [],
            selection_policy: "Test an inconsistent reference",
          },
          proposer,
          422,
        );
        assert.equal(wrongPin.code, "SYNTHESIS_UNANCHORED");
        assert.equal(wrongPin.rule, "P13");
        refusedControls.push("P13:wrong-citation-sequence");

        const modes = citationAnchors
          .map((a) => `- ${a.target_id}@${a.target_version} — ${a.assertion_summary}`)
          .join("\n");
        const groundedDraft = await call(
          `/v1/sessions/${proposerSession.session_id}/synthesize`,
          {
            covers_through: maxSeq,
            body_md: `## Reported verification modes\n\nProvisional map for ${target} from the seed dossier.\n\n${modes}\n\n${opinion.review_id} leaves source verification and novelty unresolved. The supplement has metadata only.`,
            anchors: [
              { target_kind: "claim", target_id: litClaim.claim_id, target_version: 1 },
              ...citationAnchors,
              { target_kind: "review", target_id: opinion.review_id },
            ],
            omitted: ["appel-haken-1977-supplement-metadata (gateway metadata only)"],
            selection_policy: "Include anchored primary verification-mode records only",
          },
          proposer,
          201,
        );
        SynthesizeResponseSchema.parse(groundedDraft);
        assert.equal(groundedDraft.state, "draft");
        assert.equal(Object.hasOwn(groundedDraft, "event_id"), false);
        const groundedSynth = await sponsorCall(
          sponsor,
          "POST",
          `/v1/sponsors/problems/${problemId}/syntheses/${groundedDraft.synthesis_id}/publish`,
          "sponsor.syntheses.drafts.publish",
          undefined,
          201,
        );
        SynthesisDraftPublishResponseSchema.parse(groundedSynth);
        assert.equal(groundedSynth.synthesis_id, groundedDraft.synthesis_id);
        assert.ok(groundedSynth.synthesis_id.startsWith("SYNTH-"));
        assert.equal(groundedSynth.anchors_count, 6);
        synthesisEvent = groundedSynth.event_id;
        createdObjects.push(groundedSynth.synthesis_id);
      }

      // 5. Close both sessions with clean handbacks.
      await call(
        `/v1/sessions/${proposerSession.session_id}/close`,
        {
          handback: `Completed W12.1 ${dossier.id} author loop with planted controls verified.`,
          promote: [],
          keep: [],
          discard: [],
        },
        proposer,
        201,
      );
      await call(
        `/v1/sessions/${reviewerSession.session_id}/close`,
        {
          handback: `Completed W12.1 ${dossier.id} independent review loop.`,
          promote: [],
          keep: [],
          discard: [],
        },
        reviewer,
        201,
      );

      // 6. Verify Diptych agent faces (.json + .md) and gzipped export.
      const faceJson = ProblemFaceResponseSchema.parse(await call(`/p/${problemId}.json`));
      const faceMdResp = await worker.fetch(`${origin}/p/${problemId}.md`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(faceMdResp.status, 200);
      const faceMd = await faceMdResp.text();
      assert.ok(faceMd.includes(problemId));
      assert.ok(!faceMd.includes("PROVED"), "Rule A4: no PROVED banner on seed ladder face");

      const exportResp = await worker.fetch(`${origin}/p/${problemId}/export.jsonl.gz`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(exportResp.status, 200);
      const exportBytes = new Uint8Array(await exportResp.arrayBuffer());
      assert.ok(exportBytes.byteLength > 40, "Gzipped ledger export must be non-empty");
      const exportLines = gunzipSync(exportBytes)
        .toString("utf8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0);
      assert.ok(exportLines.length >= 2, "Decompressed ledger export must contain event records");
      for (const line of exportLines) {
        assert.ok(!line.includes(privateProbe), "private draft reached the public archive");
        const parsed = JSON.parse(line);
        assert.equal(typeof parsed, "object");
        if (citationSources.has(parsed.seq)) {
          const source = citationSources.get(parsed.seq);
          const citation = JSON.parse(parsed.payload_json);
          assert.equal(citation.locator, source.locator);
          assert.equal(citation.excerpt, source.excerpt);
          citationSources.delete(parsed.seq);
        }
        if (synthesisEvent && parsed.event_id === synthesisEvent) {
          assert.equal(parsed.type, "synthesis.created");
          const synthesis = JSON.parse(parsed.payload_json);
          assert.deepEqual(
            synthesis.anchors.filter((a) => a.target_kind === "citation"),
            citationAnchors,
          );
          assert.match(synthesis.body_md, /novelty unresolved/);
          assert.ok(synthesis.omitted.some((entry) => entry.includes("supplement-metadata")));
          synthesisEvent = undefined;
        }
        if (publicationDigests.has(parsed.event_id)) {
          assert.equal(sha256(parsed.payload_json), publicationDigests.get(parsed.event_id));
          publicationDigests.delete(parsed.event_id);
        }
      }
      assert.equal(publicationDigests.size, 0, "public record missing from the export");
      assert.equal(citationSources.size, 0, "citation missing from the export");
      assert.equal(synthesisEvent, undefined, "synthesis missing from the export");

      const record = {
        facility: "OPS.2a",
        stage: `seed-ladder-${dossier.id}`,
        rung: dossier.rung,
        problem_id: problemId,
        dossier_digest: dossierDigest,
        statement_digest: statementDigest,
        export_sha256: sha256(exportBytes),
        cursor: faceJson.cursor,
        created_objects: createdObjects,
        refused_controls: refusedControls,
        duration_ms: Date.now() - startedMs,
        status: "pass",
      };
      rungReports.push(record);
      console.log(JSON.stringify(record));
    }

    await checkLocalCohort(call, [actorForRung(1), actorForRung(4)], {
      token: reviewer,
      sponsor: sponsorRev,
    });
    console.log(
      JSON.stringify({
        stage: "seed-ladder-real-bindings",
        status: "pass",
        environment: "local-workerd-d1",
        manifest_digest: manifestDigest,
        rungs_completed: rungReports.length,
        rungs: rungReports.map((r) => ({
          rung: r.rung,
          problem_id: r.problem_id,
          cursor: r.cursor,
          refused_controls: r.refused_controls,
        })),
        unproven_scientific_conclusions:
          "Local mechanical checks only. No Mathlib compilation, live literature retrieval, novelty determination or hosted multi-sponsor acceptance.",
      }),
    );
  },
);
