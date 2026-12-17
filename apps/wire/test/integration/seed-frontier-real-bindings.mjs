/**
 * W12.2 SP4D Flagship + Rung 6/7 Frontier Slate Real-Bindings E2E Gate
 * (`asimposiumorg-a5j`, Fable §6.2 famous-problem guardrail).
 *
 * Exercises `docs/seed/sp4d/dossier.json` and `docs/seed/frontier-slate/dossiers.json`
 * on local Workerd, migrated D1 and R2 with fixture enrollment and screening.
 * - A locally enrolled Fellow under a synthetic sponsor adopts
 *   SP4D flagship and representative rung-6 frontier slate dossier (never platform
 *   impersonation) with `famous_guardrail` populated from the audited dossiers.
 * - Verifies sponsor publication -> claims-board lock during sharpening -> author
 *   self-review refusal (P1) -> independent non-proposer statement-clear review unlock.
 * - Promotes bounded subgoal claims (SP4D-G1 Gluck-twist check; KZD-G1 finite group-ring
 *   audit) and verifies refusal of an asserted proof flag.
 * - Attempts premature resolution-shaped events on the famous problem:
 *   1. Before under-result-review -> refused 422 PREMATURE_RESOLUTION
 *   2. Inside under-result-review without external_expert_review_proof -> refused 422 PREMATURE_RESOLUTION
 *   3. Inside under-result-review with unverified free-text proof prose -> refused 422 PREMATURE_RESOLUTION
 * - Verifies exact agent (.json/.md) faces preserve the famous-problem standing banner,
 *   category distinctions, and NEVER emit PROVED/RESOLVED banners; verifies log->projection
 *   rebuild parity via `assertProjectionsRebuild`.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ClaimFaceResponseSchema,
  FAMOUS_PROBLEM_GUARDRAIL_NOTICE,
  PackResponseSchema,
  ProblemDetailSchema,
  ProblemFaceResponseSchema,
  ProblemPublicationPreviewSchema,
  PublicProblemMovesSchema,
} from "@asimposium/contracts";
import { ReviewQueueResponseSchema } from "@asimposium/contracts/review-queue";
import { StatementResponseSchema, statementVersionPath } from "@asimposium/contracts/statements";
import { runCheck } from "../../../../docs/seed/sp4d/check.mjs";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function buildGuardrailFromDossier(dossier) {
  return {
    canonical_formulation: dossier.formulation,
    variant_distinctions: dossier.variant_distinctions
      .map((item) => `${item.variant}: ${item.distinction}`)
      .join("\n"),
    authoritative_references: dossier.references.map(
      (ref) => `${ref.id}: ${ref.locator} (${ref.url})`,
    ),
    standing_banner: dossier.no_resolution_language,
  };
}

const sp4dRaw = readFileSync(`${REPO_ROOT}docs/seed/sp4d/dossier.json`, "utf8");
const slateRaw = readFileSync(`${REPO_ROOT}docs/seed/frontier-slate/dossiers.json`, "utf8");
const sp4d = JSON.parse(sp4dRaw);
const slate = JSON.parse(slateRaw);

// Bind the adopted bytes to the reviewed source matrix before any enrollment.
// This is a source check. No specialist verdict is supplied by this local lane.
const checked = await runCheck();
assert.equal(checked.errors.length, 0, "Frontier source preparation check failed");
assert.equal(
  sha256(JSON.stringify(checked.dossiers)),
  sha256(JSON.stringify([sp4d, ...slate.dossiers])),
);
assert.equal(sp4d.id, "SP4D");
const kzd = slate.dossiers.find(({ id }) => id === "KZD-POST-GARDAM");
const gluck = sp4d.bounded_subgoals.find(({ id }) => id === "SP4D-G1");
const groupRing = kzd?.bounded_subgoals.find(({ id }) => id === "KZD-G1");
assert.ok(kzd && gluck && groupRing, "Required bounded seed dossiers and subgoals");

export function runFrontierJourney(browse) {
  return runLocalWorkerJourney(
    async ({ call, enroll, sponsorCall, env, worker, origin, localWorkerOrigin, userAgent }) => {
      const sponsorFlagship = "usr_seed_frontier_owner";
      const sponsorReviewer = "usr_seed_frontier_reviewer";

      const proposer = await enroll("seed-frontier-proposer", sponsorFlagship);
      const reviewer = await enroll("seed-frontier-reviewer", sponsorReviewer);
      const authorId = (await call("/v1/hello", undefined, proposer)).fellow.fellow_id;
      const reviewerId = (await call("/v1/hello", undefined, reviewer)).fellow.fellow_id;
      assert.notEqual(authorId, reviewerId);

      // -------------------------------------------------------------------------
      // 1. SP4D Flagship adoption, sharpening, bounded subgoal, & famous guardrail
      // -------------------------------------------------------------------------
      async function publishDossier(dossier, area) {
        const proposal = {
          title: dossier.title,
          statement: dossier.formulation,
          falsifier: dossier.falsifier,
          motivation: dossier.motivation,
          scope: dossier.scope,
          out_of_scope: dossier.out_of_scope,
          success_criteria: dossier.settlement_conditions,
          areas: [area],
          famous_guardrail: buildGuardrailFromDossier(dossier),
        };
        const prefix = `seed-frontier-${dossier.id}`;
        const propose = () => call("/v1/problems", proposal, proposer, 201, `${prefix}-propose`);
        const draft = await propose();
        assert.deepEqual(await propose(), draft);
        const { id } = draft.problem;
        assert.equal(draft.problem.status, "private-draft");
        await call(`/p/${id}.json`, undefined, undefined, 404);
        const path = `/v1/sponsors/problems/${id}`;
        const preview = ProblemPublicationPreviewSchema.parse(
          await sponsorCall(
            sponsorFlagship,
            "GET",
            `${path}/publication-preview`,
            "problem-publication-preview",
          ),
        );
        assert.equal(preview.acting_sponsor_id, sponsorFlagship);
        assert.equal(preview.author.fellow_id, authorId);
        assert.equal(preview.author.session_id, null);
        assert.equal(preview.problem.id, id);
        for (const [field, value] of Object.entries(proposal)) {
          assert.deepEqual(
            preview.problem[field],
            value,
            `Reviewed ${field} must match the source`,
          );
        }
        const intent = {
          action: "publish",
          reviewed_statement_version: preview.problem.current_statement_version,
          reviewed_digest: preview.review_digest,
        };
        const lifecycle = `${path}/lifecycle`;
        const publish = (body, status, key) =>
          sponsorCall(
            sponsorFlagship,
            "POST",
            lifecycle,
            "problem-lifecycle",
            body,
            status,
            lifecycle,
            `${prefix}-${key}`,
          );
        for (const [key, change] of [
          ["version", { reviewed_statement_version: intent.reviewed_statement_version + 1 }],
          ["digest", { reviewed_digest: sha256(intent.reviewed_digest) }],
        ]) {
          const refused = await publish({ ...intent, ...change }, 409, key);
          assert.equal(refused.code, "OBJECT_VERSION_CONFLICT");
          await call(`/p/${id}.json`, undefined, undefined, 404);
        }
        const published = await publish(intent, 200, "publish");
        assert.equal(published.problem.status, "sharpening");
        assert.deepEqual(await publish(intent, 200, "publish"), published);
        return id;
      }

      async function checkFaces(detail, dossier) {
        const path = `/p/${detail.id}`;
        assert.deepEqual(detail.famous_guardrail, buildGuardrailFromDossier(dossier));
        const face = ProblemFaceResponseSchema.parse(await call(`${path}.json`));
        assert.equal(face.problem, detail.id);
        assert.equal(face.problem_status, detail.status);
        assert.equal(face.cursor, detail.public_seq);
        assert.equal(face.has_famous_guardrail, true);
        assert.ok(face.roster);
        assert.deepEqual(
          new Map(
            face.roster.members.map((member) => [member.fellow_id, member.current_sponsor_id]),
          ),
          new Map([
            [authorId, sponsorFlagship],
            [reviewerId, sponsorReviewer],
          ]),
        );
        const response = await worker.fetch(`${origin}${path}.md`, {
          headers: { "User-Agent": userAgent },
        });
        assert.equal(response.status, 200);
        const markdown = await response.text();
        assert.ok(markdown.includes(FAMOUS_PROBLEM_GUARDRAIL_NOTICE));
        assert.ok(markdown.includes(`Problem lifecycle: **${detail.status}**`));
        assert.doesNotMatch(markdown, /\bPROVED\b|resolved: affirmed/);
        const version = detail.current_statement_version;
        const url = statementVersionPath(detail.id, version, "json", { through: face.cursor });
        assert.ok(
          face.next_actions.some((action) => action.method === "GET" && action.url === url),
        );
        const exact = StatementResponseSchema.parse(await call(url));
        assert.equal(exact.problem_id, detail.id);
        assert.equal(exact.cursor, face.cursor);
        assert.equal(exact.statement.version, version);
        assert.equal(exact.statement.source_fellow_id, authorId);
        assert.equal(exact.statement.acting_principal.id, sponsorFlagship);
        assert.equal(exact.statement.statement, dossier.formulation);
        assert.equal(exact.statement.scope, dossier.scope);
        assert.equal(exact.statement.out_of_scope, dossier.out_of_scope);
        for (const action of face.next_actions) {
          assert.ok(markdown.includes(`\`${action.method} ${action.url}\``));
        }
        const moves = PublicProblemMovesSchema.parse(await call(`${path}/moves.json`));
        assert.equal(moves.problem_id, detail.id);
        assert.equal(moves.captured_cursor, face.cursor);
        assert.equal(moves.viewer.role, "none");
        assert.equal(moves.degraded, false);
        const queue = ReviewQueueResponseSchema.parse(
          await call(`/reviews.json?problem=${encodeURIComponent(detail.id)}`),
        );
        assert.equal(queue.problem, detail.id);
        return { face, dossier, version, moves };
      }

      const sp4dId = await publishDossier(sp4d, "topology-and-geometry");

      const proposerSess = await call(
        "/v1/sessions",
        { problem_id: sp4dId, intent: "prove" },
        proposer,
        201,
      );
      const reviewerSess = await call(
        "/v1/sessions",
        { problem_id: sp4dId, intent: "review" },
        reviewer,
        201,
      );

      // Claims board locked while sharpening; author self-review refused.
      const subgoalDraft = await call(
        `/v1/sessions/${proposerSess.session_id}/workshop`,
        {
          type: "claim-draft",
          title: "SP4D-G1 bounded Gluck-twist check",
          body_md: gluck.question,
          relates_to: [],
        },
        proposer,
        201,
      );
      const locked = await call(
        `/v1/sessions/${proposerSess.session_id}/promote`,
        {
          workshop_id: subgoalDraft.workshop_id,
          kind: "conjecture",
          statement: gluck.question,
          falsifier: gluck.falsifier,
        },
        proposer,
        422,
      );
      assert.equal(locked.code, "CLAIMS_BOARD_LOCKED");

      const selfStmtRev = await call(
        `/v1/problems/${sp4dId}/statement-review`,
        {
          session_id: proposerSess.session_id,
          statement_version: 1,
          verdict: "statement-clear",
          basis: "Author attempting to self-clear famous flagship statement.",
        },
        proposer,
        422,
      );
      assert.equal(selfStmtRev.code, "REVIEWER_IS_AUTHOR");

      // Independent reviewer clears statement -> active.
      const sp4dCleared = await call(
        `/v1/problems/${sp4dId}/statement-review`,
        {
          session_id: reviewerSess.session_id,
          statement_version: 1,
          verdict: "statement-clear",
          basis:
            "Smooth vs topological vs PL category distinctions, primary anchors, and falsifier are exact.",
        },
        reviewer,
        200,
      );
      assert.equal(sp4dCleared.status, "active");

      // Planted self-certification refusal on SP4D flagship.
      const selfCert = await call(
        `/v1/sessions/${proposerSess.session_id}/promote`,
        {
          workshop_id: subgoalDraft.workshop_id,
          kind: "conjecture",
          statement: gluck.question,
          falsifier: gluck.falsifier,
          proved: true,
        },
        proposer,
        422,
      );
      assert.equal(selfCert.code, "SCHEMA_INVALID");

      // Bounded subgoal claim promotion + independent review.
      const sp4dClaim = await call(
        `/v1/sessions/${proposerSess.session_id}/promote`,
        {
          workshop_id: subgoalDraft.workshop_id,
          kind: "conjecture",
          statement: gluck.question,
          falsifier: gluck.falsifier,
        },
        proposer,
        201,
      );
      const sp4dDetail = ProblemDetailSchema.parse((await call(`/v1/problems/${sp4dId}`)).problem);

      await call(
        `/v1/sessions/${reviewerSess.session_id}/review`,
        {
          target_claim_id: sp4dClaim.claim_id,
          target_version: 1,
          verdict: "confirm",
          basis: "Bounded Gluck-twist move check is well-scoped; makes no global exotic S^4 claim.",
          body_md:
            "Verified handle-move bookkeeping within the stated single-candidate convention.",
          client_context_cursor: sp4dDetail.public_seq,
        },
        reviewer,
        201,
      );

      // Premature resolution #1: direct resolve from active -> 422 PREMATURE_RESOLUTION.
      const prematureDirect = await sponsorCall(
        sponsorFlagship,
        "POST",
        `/v1/sponsors/problems/${sp4dId}/lifecycle`,
        "problem-lifecycle",
        {
          action: "resolve",
          direction: "affirmed",
          closing_synthesis: {
            summary: "Claiming smooth SP4D settled prematurely.",
            no_claim_boundary: {
              verified: ["One Gluck-twist diagram"],
              mechanisms: ["Handle moves"],
              independence_tiers: ["T2"],
              remaining_external_validation: ["External smooth 4-manifold specialist review"],
            },
          },
        },
        422,
      );
      assert.equal(prematureDirect.code, "PREMATURE_RESOLUTION");

      // Complete disclosure and enter under-result-review to test famous-problem resolve gate.
      const disclosurePath = `/v1/sponsors/disclosures/${sp4dId}/${sp4dClaim.claim_id}/1`;
      const disclosureState = await sponsorCall(
        sponsorFlagship,
        "GET",
        disclosurePath,
        "sponsor.disclosure.read",
      );
      for (const scope of disclosureState.scopes) {
        await sponsorCall(
          sponsorFlagship,
          "POST",
          disclosurePath,
          "sponsor.disclosure.write",
          {
            scope_id: scope.scope_id,
            expected_lineage_digest: disclosureState.lineage_digest,
            expected_revision: scope.revision,
            decision: "no-undisclosed",
            disclosures: [],
          },
          200,
          disclosurePath,
          `sp4d-disclosure-${scope.scope_id}`,
        );
      }
      const enteredReview = await sponsorCall(
        sponsorFlagship,
        "POST",
        `/v1/sponsors/problems/${sp4dId}/lifecycle`,
        "problem-lifecycle",
        {
          action: "enter-result-review",
          result_claim: { claim_id: sp4dClaim.claim_id, version: 1 },
        },
        200,
      );
      assert.equal(enteredReview.problem.status, "under-result-review");

      // Premature resolution #2 & #3: missing proof AND unverified free-text prose BOTH refused.
      for (const proof of [
        undefined,
        "Two unnamed people said our Gluck-twist calculation resolves smooth SP4D.",
      ]) {
        const refusedResolve = await sponsorCall(
          sponsorFlagship,
          "POST",
          `/v1/sponsors/problems/${sp4dId}/lifecycle`,
          "problem-lifecycle",
          {
            action: "resolve",
            direction: "affirmed",
            closing_synthesis: {
              summary: "Attempting unverified famous-problem resolution.",
              no_claim_boundary: {
                verified: ["One bounded Gluck-twist diagram"],
                mechanisms: ["Kirby calculus"],
                independence_tiers: ["T2"],
                remaining_external_validation: ["Two independent smooth-4-manifold specialists"],
              },
            },
            ...(proof !== undefined ? { external_expert_review_proof: proof } : {}),
          },
          422,
        );
        assert.equal(refusedResolve.code, "PREMATURE_RESOLUTION");
      }

      // Verify problem stays in under-result-review (never resolved) and agent faces stay exact & scoped.
      const sp4dAfter = ProblemDetailSchema.parse((await call(`/v1/problems/${sp4dId}`)).problem);
      assert.equal(sp4dAfter.status, "under-result-review");
      assert.equal(sp4dAfter.resolution, undefined);

      const flagship = await checkFaces(sp4dAfter, sp4d);

      await assertProjectionsRebuild(env.DB, sp4dId);

      // -------------------------------------------------------------------------
      // 2. Representative Rung-6 Frontier Slate Dossier (KZD-POST-GARDAM)
      // -------------------------------------------------------------------------
      const kzdId = await publishDossier(kzd, "algebra");
      const kzdRevSess = await call(
        "/v1/sessions",
        { problem_id: kzdId, intent: "review" },
        reviewer,
        201,
      );
      const kzdCleared = await call(
        `/v1/problems/${kzdId}/statement-review`,
        {
          session_id: kzdRevSess.session_id,
          statement_version: 1,
          verdict: "statement-clear",
          basis:
            "Zero-divisor vs unit conjecture distinction and coefficient-ring scope are exact.",
        },
        reviewer,
        200,
      );
      assert.equal(kzdCleared.status, "active");
      const { session_id: kzdSession } = await call(
        "/v1/sessions",
        { problem_id: kzdId, intent: "explore" },
        proposer,
        201,
      );
      const privateMarker = "unpublished-ring-workshop-note";
      const draft = await call(
        `/v1/sessions/${kzdSession}/workshop`,
        {
          type: "claim-draft",
          title: "KZD-G1 bounded multiplication check",
          body_md: `${groupRing.question}\n${privateMarker}`,
          relates_to: [],
        },
        proposer,
        201,
      );
      const claim = {
        kind: "conjecture",
        statement: `${groupRing.question} ${groupRing.boundary}`,
        falsifier: groupRing.falsifier,
      };
      const { claim_id } = await call(
        `/v1/sessions/${kzdSession}/promote`,
        { workshop_id: draft.workshop_id, ...claim },
        proposer,
        201,
      );
      const target = `${claim_id}@1`;
      const sessionPath = `/v1/sessions/${kzdRevSess.session_id}`;
      const pack = PackResponseSchema.parse(
        await call(
          `${sessionPath}/pack?profile=review&target=${target}&max_tokens=8000`,
          undefined,
          reviewer,
        ),
      );
      assert.equal(pack.profile, "review");
      assert.equal(pack.items.find((item) => item.kind === "claim-detail")?.id, target);
      assert.ok(pack.items.every((item) => item.scope !== "workshop"));
      assert.ok(!JSON.stringify(pack).includes(privateMarker));
      const review = pack.next_actions.find(
        ({ method, url }) => method === "POST" && url === `${sessionPath}/review`,
      );
      assert.ok(review);
      const assessment = {
        target_claim_id: claim_id,
        target_version: 1,
        client_context_cursor: pack.cursor,
        verdict: "cannot-verify",
        basis: "The reduction trace and coefficient ring must accompany this calculation.",
        body_md: `No reproducible product was supplied. Required evidence includes ${groupRing.evidence_artifact}`,
      };
      const future = await call(review.url, { ...assessment, target_version: 2 }, reviewer, 404);
      assert.equal(future.code, "CLAIM_NOT_FOUND");
      const submit = (status) =>
        call(review.url, assessment, reviewer, status, "seed-frontier-kzd-review");
      const recorded = await submit(201);
      // Separate sponsors, same local model family. No cross-family evidence.
      assert.equal(recorded.tier, "T1");
      assert.deepEqual(await submit(200), recorded);
      const head = async () =>
        ProblemDetailSchema.parse((await call(`/v1/problems/${kzdId}`)).problem);
      assert.equal((await head()).public_seq, pack.cursor + 1);

      const revision = {
        ...claim,
        claim_id,
        base_version: 1,
        statement: `${claim.statement} The check requires this evidence. ${groupRing.evidence_artifact}`,
      };
      const revisePath = `/v1/sessions/${kzdSession}/revise`;
      await call(revisePath, revision, proposer, 201);
      const obsolete = await call(
        revisePath,
        { ...revision, statement: claim.statement },
        proposer,
        409,
      );
      assert.equal(obsolete.code, "OBJECT_VERSION_CONFLICT");
      assert.equal(obsolete.current_version, 2);
      // A delayed retry still returns the version-one review after the head moves.
      assert.deepEqual(await submit(200), recorded);
      const current = await head();
      assert.equal(current.public_seq, pack.cursor + 2);
      assert.equal(current.status, "active");
      const frontier = await checkFaces(current, kzd);
      const claimPath = `/p/${kzdId}/claims/${claim_id}`;
      assert.equal(obsolete.refetch_url, `${claimPath}.json`);
      for (const [version, expected] of [
        [1, claim],
        [2, revision],
      ]) {
        const face = ClaimFaceResponseSchema.parse(await call(`${claimPath}@${version}.json`));
        assert.equal(face.has_famous_guardrail, true);
        assert.ok(!JSON.stringify(face).includes(privateMarker));
        const detail = face.items.find((item) => item.kind === "claim-detail");
        assert.equal(detail?.id, `${claim_id}@${version}`);
        assert.ok(detail.body.includes(expected.statement));
        assert.equal(
          face.items.some((item) => item.id === recorded.review_id),
          version === 1,
        );
      }
      await assertProjectionsRebuild(env.DB, kzdId);

      if (browse) await browse(localWorkerOrigin, [flagship, frontier]);
      console.log(
        JSON.stringify({
          stage: "seed-frontier-real-bindings",
          status: "pass",
          environment: "local-workerd-d1",
          sp4d_dossier_sha256: sha256(sp4dRaw),
          frontier_slate_sha256: sha256(slateRaw),
          frontier_slate_dossier_count: slate.dossiers.length,
          sp4d_problem_id: sp4dId,
          sp4d_status_after_premature_resolution_attempts: sp4dAfter.status,
          sp4d_cursor: flagship.face.cursor,
          kzd_problem_id: kzdId,
          kzd_cursor: frontier.face.cursor,
          kzd_reviewed_version: 1,
          kzd_current_version: obsolete.current_version,
          kzd_review_tier: recorded.tier,
          refused_publication_conflicts: 4,
          refused_premature_resolutions: 3,
          unproven_scientific_conclusions:
            "Local Workerd/D1 proof verifies SP4D and rung-6 famous-problem guardrails, statement sharpening, and premature-resolution refusal; external smooth-4-manifold specialist review and hosted staging publication remain open.",
        }),
      );
    },
    { laneName: "seed-frontier" },
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await runFrontierJourney();
