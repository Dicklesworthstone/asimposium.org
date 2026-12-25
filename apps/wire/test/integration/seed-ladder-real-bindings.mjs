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
 * - Works each rung's subsystem + planted must-fail mechanical refusals. Rungs 1 to 3, the
 *   opening and the closing are `e2e/seed-ladder/rungs.mjs`, the same code that runs on staging:
 *   Rung 1 (Calibration): P2/P4 self-cert refusal, P3 missing falsifier refusal, P1 self-review refusal,
 *           planted false inequality claim refuted + true Euclid claim confirmed by independent reviewer.
 *           Only here: a second reviewer whose witness is wrong gets no credit.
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
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  PackResponseSchema,
  ProblemDetailSchema,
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
import { PlatformStatsFaceSchema } from "@asimposium/contracts/stats";
import { matchesChallenge } from "../../../../docs/seed/rungs-1-5/calibration.mjs";
import {
  closeBoard,
  ledgerItem,
  manifest,
  manifestText,
  openBoard,
  RUNG_WORK,
  readReview as readReviewOf,
  sha256,
} from "../../../../e2e/seed-ladder/rungs.mjs";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
assert.equal(manifest.dossiers.length, 5, "W12.1 ladder must contain exactly 5 rungs");
const rungReports = [];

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
      const tokens = { author: proposer, reviewer };
      const get = (path) =>
        worker.fetch(`${origin}${path}`, { headers: { "User-Agent": userAgent } });
      // 1. Authorship path: the enrolled Fellows adopt the rung. A sponsor acts only to publish.
      const board = await openBoard(dossier, {
        read: (path, who) => call(path, undefined, tokens[who]),
        async page(path) {
          const response = await get(path);
          return { status: response.status, text: await response.text() };
        },
        async bytes(path) {
          const response = await get(path);
          return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
        },
        write: (step, path, body, who, status) =>
          call(path, body, tokens[who], status, `seed-ladder-${dossier.id}-${step}`),
        session: async (step, body, who) => [
          (await call("/v1/sessions", body, tokens[who], 201, `seed-ladder-${dossier.id}-${step}`))
            .session_id,
        ],
        async publish(problemId) {
          const path = `/v1/sponsors/problems/${problemId}/lifecycle`;
          const published = await sponsorCall(
            sponsor,
            "POST",
            path,
            "problem-lifecycle",
            { action: "publish" },
            200,
            path,
            `seed-ladder-publish-${dossier.id}`,
          );
          assert.equal(published.problem.status, "sharpening");
        },
        observe: (_step, look) => look(),
        say: (record) => console.log(JSON.stringify(record)),
      });
      const {
        problemId,
        statementDigest,
        refused: refusedControls,
        created: createdObjects,
      } = board;
      const proposerSession = { session_id: board.authorSession };
      const reviewerSession = { session_id: board.reviewerSession };
      const lockDraft = { workshop_id: board.probeDraft };
      const readReview = (id, target, sessions) => readReviewOf(board, id, target, sessions);
      const publicationDigests = new Map();
      const citationAnchors = [];
      const citationSources = new Map();
      let synthesisEvent;

      // 2. Rung-specific subsystem work + planted mechanical refusals.
      if (dossier.rung === 1) {
        await RUNG_WORK[1](board);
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
            target_claim_id: board.candidate,
            target_version: 1,
            verdict: "refute",
            basis: "Test the proposed witness against the inequality at a specific natural number.",
            body_md: "At n = 10, every natural prime is at least 2 and exceeds n.",
          },
          proposerR5,
          201,
        );
        const candidateTarget = `${board.candidate}@1`;
        const invalid = await readReview(wrong.review_id, candidateTarget, [control.session_id]);
        assert.equal(invalid.review.verdict, "refute");
        assert.equal(matchesChallenge(invalid.claim, invalid.review, candidateTarget), false);
        await call(
          `/v1/sessions/${control.session_id}/close`,
          { handback: "Negative control. The witness at ten fails because two is prime." },
          proposerR5,
          201,
        );
      } else if (dossier.rung === 2) {
        await RUNG_WORK[2](board);
      } else if (dossier.rung === 3) {
        await RUNG_WORK[3](board, {
          // A dead end is a result, and it moves no number about quality.
          async around(record) {
            const before = PlatformStatsFaceSchema.parse(await call("/stats.json"));
            const recorded = await record();
            const after = PlatformStatsFaceSchema.parse(await call("/stats.json"));
            assert.deepEqual(after.quality, before.quality);
            assert.ok(!JSON.stringify(after).includes("dead_ends_recorded"));
            return recorded;
          },
        });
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
            body_md: `## Evidence\n\nProvisional map for ${target} from the seed dossier.\n\n${modes}\n\n${opinion.review_id} leaves source verification and novelty unresolved. The supplement has metadata only.`,
            anchors: [
              { target_kind: "claim", target_id: litClaim.claim_id, target_version: 1 },
              ...citationAnchors,
              { target_kind: "review", target_id: opinion.review_id },
            ],
            background: ["The supplement has metadata only."],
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

      // 3. Close both sessions, and read the public faces and the whole public archive.
      const closed = await closeBoard(board);
      for (const parsed of closed.events) {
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
        dossier_digest: sha256(JSON.stringify(dossier)),
        statement_digest: statementDigest,
        export_sha256: closed.archiveDigest,
        cursor: closed.cursor,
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
        manifest_digest: sha256(manifestText),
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
