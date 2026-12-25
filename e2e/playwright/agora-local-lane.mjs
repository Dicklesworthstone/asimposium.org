/**
 * Real-browser Agora lane (bead asimposiumorg-uaw7).
 *
 *   node e2e/playwright/agora-local-lane.mjs            # builds for the local Worker, then runs next start
 *   node e2e/playwright/agora-local-lane.mjs --build    # same production lane (bun run e2e:agora-local)
 *   node e2e/playwright/agora-local-lane.mjs --dev      # identical checks on next dev --webpack; no production-build claim
 *   node e2e/playwright/agora-local-lane.mjs --readiness # only the eight observations with an existing local build
 *   node e2e/playwright/agora-local-lane.mjs --readiness --build # build Agora for this Worker first
 *   node e2e/playwright/agora-local-lane.mjs --dev --seed-frontier # local SP4D and group-ring journeys
 *   ASIMPOSIUM_CHROMIUM_EXECUTABLE=/path/to/chrome ... # optional existing local Chromium
 *
 * Exits 0 pass, 1 fail, 78 blocked (AGORA_LANE_BROWSER_UNAVAILABLE: no
 * Chromium binary; checked before any build). The apps/web security gate runs
 * this lane.
 *
 * Boots the real Worker on local Workerd/D1/R2 (the gauntlet's local target,
 * seeded only through real routes), then `next start` for Agora pointed at it,
 * then drives Chromium with JavaScript enabled and disabled. It checks what the
 * W8 closures claimed without a browser: pages render real ledger data, served
 * security headers, untrusted text never executes, private workshop bytes never
 * reach a public page, axe finds no critical violations, and keyboard focus
 * starts at the skip link.
 *
 * Signed-in sponsor leg: Agora holds the local Worker's envelope key, and the
 * sponsor browser carries a real Auth.js session cookie minted with Agora's
 * own AUTH_SECRET by next-auth's `encode` (the same JWE a Google callback
 * yields). It checks the S-3 split through real pages: the sponsor's private
 * workshop shows the Fellow's draft; the same URL anonymously, and every
 * public page, never does; the private response is not publicly cacheable.
 * Workshop buttons exercise real signed actions: failed low-bar promotion,
 * keep, discard/reopen, and publication of exact stored Fellow claims,
 * hypotheses, evidence and reviews, with real public record links and computed classes,
 * including a browser reload that retains the completed archived draft.
 * A directive is issued by clicking the console's server action, lands once in
 * the Fellow's inbox (never another sponsor's Fellow, never a public face),
 * is acknowledged by the Fellow, and shows as acknowledged on the console.
 * Sponsor commentary is posted, corrected and removed through actual forms;
 * the ledger keeps attribution and correction links, while public scientific
 * faces omit the commentary. Account changes and private destinations refuse.
 * Share cards: each page's og:image is a 1200x630 PNG Chromium decodes, and
 * the problem card changes after a public write (it follows the live face).
 *
 * Not covered: the Google OAuth exchange itself (xeg), staging/Vercel
 * behaviour and edge caches (3zn), hosted screening.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { SITE } from "../../apps/web/lib/site.ts";
import { PROBLEM_NEEDS_VISIBLE_SCOPE_SQL } from "../../apps/wire/src/discovery/problem-needs-sql.ts";
import {
  PUBLIC_EXPORT_FORMAT,
  PUBLIC_EXPORT_OMISSION_FORMAT,
  parsePublicProblemExport,
  verifyPublicProblemExportChain,
} from "../../apps/wire/src/krater/export.ts";
import { PUBLIC_EXPORT_MAX_BYTES } from "../../apps/wire/src/ledger/event-export-snapshot.ts";
import { EventTailResponseSchema } from "../../packages/contracts/src/event-tail.ts";
import { HonorsResponseSchema } from "../../packages/contracts/src/honors.ts";
import {
  ClaimFaceResponseSchema,
  ProblemFaceResponseSchema,
  ProblemsIndexResponseSchema,
  SINGLE_TEAM_PROBLEM_NOTICE,
} from "../../packages/contracts/src/ledger.ts";
import { ProblemPresenceResponseSchema } from "../../packages/contracts/src/problem-presence.ts";
import { ReviewQueueResponseSchema } from "../../packages/contracts/src/review-queue.ts";
import {
  ReviewRequestReceiptSchema,
  ReviewRequestViewSchema,
} from "../../packages/contracts/src/review-requests.ts";
import { SEARCH_LIMIT_DEFAULT, SearchResponseSchema } from "../../packages/contracts/src/search.ts";
import {
  enrollSetupFellow,
  fellowPost,
  mintEnrollment,
  SPONSOR,
  setUpProblem,
} from "../gauntlet/local-product-flow.mjs";
import { startLocalTarget, USER_AGENT } from "../gauntlet/local-target.mjs";
import { runReferenceAgent } from "../gauntlet/reference-agent.mjs";
import { startStagingSponsorApproval } from "../gauntlet/sponsor-approval.ts";
import { parseJoinUrlsFile, runStagingCohort } from "../gauntlet/staging-product-flow.mjs";
import { citationsBrowsing, citationsWithdrawal, seedCitations } from "./citations-browsing.mjs";
import {
  claimsListBrowsing,
  claimsListWithdrawal,
  directoryWhileCounting,
  seedClaimsList,
} from "./claims-list-browsing.mjs";
import { errorDictionaryBrowsing } from "./error-dictionary-browsing.ts";
import { famousResolutionBrowsing } from "./famous-resolution-browsing.mjs";
import { fellowCalibrationJourney } from "./fellow-calibration-browsing.mjs";
import { runGalleryJourney } from "./gallery-runner.ts";
import { homeExampleJourney } from "./home-example-browsing.mjs";
import {
  hypothesisLifecycleBrowsing,
  hypothesisPublicationWithdrawal,
  seedHypothesisLifecycle,
} from "./hypotheses-lifecycle.mjs";
import { ADMIN_OPERATORS, operatorModerationJourney } from "./operator-moderation.mjs";
import { joinLinksJourney } from "./join-links-browsing.mjs";
import { liveUpdatesJourney } from "./live-updates-browsing.mjs";
import { longStatementJourney } from "./long-statement-browsing.mjs";
import { problemListingJourney } from "./problem-listing-browsing.mjs";
import { problemAccessJourney } from "./problem-access-browsing.mjs";
import { problemMergesJourney } from "./problem-merges-browsing.mjs";
import { protocolPagesJourney } from "./protocol-pages-browsing.mjs";
import { beginReadiness, rehearsalMarker } from "./readiness-journey.ts";
import { researchProjectsBrowsing } from "./research-projects-browsing.ts";
import {
  scientificCollectionsBrowsing,
  scientificCollectionsWithdrawal,
  seedScientificCollections,
} from "./scientific-collections-browsing.mjs";
import { seedSyntheses, synthesisBrowsing, synthesisClosingReview } from "./synthesis-browsing.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(`${root}e2e/package.json`);
const { chromium } = require("@playwright/test");
const developmentMode = process.argv.includes("--dev");
const serverMode = developmentMode ? "development" : "production";
const browserOptions = {
  args: [`--user-agent=${USER_AGENT}`],
  ...(process.env.ASIMPOSIUM_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.ASIMPOSIUM_CHROMIUM_EXECUTABLE }
    : {}),
};
// axe-core is installed in the workspace store; resolve it from there.
const AXE = (() => {
  for (const base of [
    `${root}e2e/package.json`,
    `${root}apps/web/package.json`,
    `${root}package.json`,
  ]) {
    try {
      return createRequire(base).resolve("axe-core/axe.min.js");
    } catch {
      /* try the next workspace */
    }
  }
  return `${root}node_modules/.bun/axe-core@4.13.0/node_modules/axe-core/axe.min.js`;
})();

const XSS_CANARY =
  'Squares keep parity <script>window.__asimpXss=1</script><img src=x onerror="window.__asimpXss=2"> [link](javascript:window.__asimpXss=3) for every n in 0..77.\n\n' +
  String.raw`**Mathematical statement:** $n^2 \equiv n \pmod{2}$.

$$
\sum_{k=1}^{n} k = \frac{n(n+1)}{2}
$$

| n | parity |
| --- | --- |
| 2 | even |

Unsafe TeX stays inert: $\href{javascript:window.__asimpXss=5}{click}$.
Malformed TeX stays readable: $\frac{1}{$.`;
const WORKSHOP_CANARY = "PRIVATE-WORKSHOP-CANARY-7Q4";
const SCRATCH_CANARY = "PRIVATE-SCRATCH-CANARY-2K9";
const GAP_OBLIGATION = "State the integer parity substitution explicitly (browser obligation 7Q4)";
const AUTH_SECRET = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const SESSION_COOKIE = "asimp.session";
const DIRECTIVE_TEXT = "Focus on odd residues modulo 8 first (lane directive 7Q4).";
const results = [];
const hasCsp = (headers) =>
  typeof headers["content-security-policy"] === "string" &&
  headers["content-security-policy"].includes("default-src");
const hasNosniff = (headers) => headers["x-content-type-options"] === "nosniff";
// Fable §14 strict CSP: scripts need a nonce; inline script is never allowed.
const scriptSrc = (headers) =>
  /(?:^|;)\s*script-src ([^;]*)/.exec(headers["content-security-policy"] ?? "")?.[1] ?? "";
const strictScripts = (headers) =>
  /'nonce-[A-Za-z0-9+/=]{16,}'/.test(scriptSrc(headers)) &&
  !scriptSrc(headers).includes("'unsafe-inline'");
// A response that carries a sponsor's private bytes must never be storable by
// a shared cache (paired-principal cache leak).
const privateToCaches = (headers) => {
  const value = (headers["cache-control"] ?? "").toLowerCase();
  return /\b(private|no-store)\b/.test(value) && !/\b(public|s-maxage)\b/.test(value);
};

function record(name, pass, detail = null) {
  results.push({ name, pass, ...(detail === null ? {} : { detail }) });
  console.log(JSON.stringify({ check: name, pass, ...(detail === null ? {} : { detail }) }));
}

// Failure-only observation must not hide the original native action timeout if
// the renderer or its protocol connection has stopped responding.
async function nativeClickFailureState(page, selector) {
  let timer;
  try {
    return await Promise.race([
      page.evaluate((selector) => {
        const sources = [...document.querySelectorAll(selector)];
        return {
          ready: document.readyState,
          fonts: document.fonts.status,
          visibility: document.visibilityState,
          time_origin: performance.timeOrigin,
          now_ms: performance.now(),
          scroll_y: window.scrollY,
          viewport_height: window.innerHeight,
          navigation: performance
            .getEntriesByType("navigation")
            .slice(0, 8)
            .map((entry) => ({
              type: entry.type,
              response_end_ms: entry.responseEnd,
              load_end_ms: entry.loadEventEnd,
              duration_ms: entry.duration,
            })),
          animation_count: document.getAnimations().length,
          source_count: sources.length,
          body_child_tags: [...document.body.children]
            .slice(0, 32)
            .map((element) => element.tagName),
          next_error_document: document.documentElement.id === "__next_error__",
          not_found_templates: document.querySelectorAll(
            'template[data-dgst="NEXT_HTTP_ERROR_FALLBACK;404"]',
          ).length,
          sources: sources.slice(0, 8).map((element) => {
            const box = element.getBoundingClientRect();
            return {
              x: box.x,
              y: box.y,
              width: box.width,
              height: box.height,
              connected: element.isConnected,
            };
          }),
        };
      }, selector),
      new Promise((resolve) => {
        timer = setTimeout(
          () => resolve({ unavailable: true, reason: "diagnostic-timeout" }),
          1000,
        );
      }),
    ]);
  } catch {
    return { unavailable: true };
  } finally {
    clearTimeout(timer);
  }
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function seed(target) {
  const problemId = await setUpProblem(target);
  const author = await enrollSetupFellow(target, SPONSOR, "lane-author", [
    "promote",
    "review",
  ]);
  const session = await fellowPost(
    target,
    "/v1/sessions",
    { problem_id: problemId, intent: "prove" },
    author.token,
  );
  assert.equal(session.status, 201, `session ${session.body.code ?? ""}`);
  const sessionId = session.body.session_id;
  const draft = await fellowPost(
    target,
    `/v1/sessions/${sessionId}/workshop`,
    { type: "claim-draft", title: "Private notes", body_md: WORKSHOP_CANARY },
    author.token,
  );
  assert.equal(draft.status, 201);
  // A draft that is never promoted: only the sponsor's workshop may show it.
  const scratch = await fellowPost(
    target,
    `/v1/sessions/${sessionId}/workshop`,
    {
      type: "scratch",
      title: `Scratch <img src=x onerror="window.__asimpXss=4">`,
      body_md: `Unpromoted ${SCRATCH_CANARY}. ${XSS_CANARY}`,
    },
    author.token,
  );
  assert.equal(scratch.status, 201, `scratch ${scratch.body.code ?? ""}`);
  const promoted = await fellowPost(
    target,
    `/v1/sessions/${sessionId}/promote`,
    {
      workshop_id: draft.body.workshop_id,
      kind: "conjecture",
      statement: XSS_CANARY,
      falsifier: "An integer in 0..77 whose square has the opposite parity.",
    },
    author.token,
  );
  assert.equal(promoted.status, 201, `promote ${promoted.body.code ?? ""}`);
  const negative = await fellowPost(
    target,
    `/v1/sessions/${sessionId}/dead-ends`,
    {
      approach: `Enumerate a finite parity interval as an attempted proof over all integers. ${XSS_CANARY}`,
      why_it_fails:
        "The finite parity interval does not establish an unbounded assertion without a reduction theorem.",
      retry_predicate: "Retry after an exact finite reduction is proved for the complete domain.",
      retry_when: { kind: "statement-revised" },
    },
    author.token,
  );
  assert.equal(negative.status, 201, `negative history publication ${negative.body.code ?? ""}`);

  // A novelty-claim with one independent novelty review (another sponsor).
  const noveltyDraft = await fellowPost(
    target,
    `/v1/sessions/${sessionId}/workshop`,
    { type: "claim-draft", title: "Novelty notes", body_md: "Private novelty notes." },
    author.token,
  );
  const noveltyClaim = await fellowPost(
    target,
    `/v1/sessions/${sessionId}/promote`,
    {
      workshop_id: noveltyDraft.body.workshop_id,
      kind: "novelty-claim",
      statement: "No published work states this parity range bound before 2026.",
      falsifier: "A published statement of the same bound.",
    },
    author.token,
  );
  assert.equal(noveltyClaim.status, 201, `novelty promote ${noveltyClaim.body.code ?? ""}`);
  const reviewer = await enrollSetupFellow(
    target,
    "usr_agora_lane_reviewer",
    "lane-reviewer",
    ["review"],
  );
  const reviewSession = await fellowPost(
    target,
    "/v1/sessions",
    { problem_id: problemId, intent: "review" },
    reviewer.token,
  );
  const noveltyReview = await fellowPost(
    target,
    `/v1/sessions/${reviewSession.body.session_id}/review`,
    {
      target_claim_id: noveltyClaim.body.claim_id,
      target_version: 1,
      verdict: "inform",
      basis: "Searched an index for the bound.",
      capable_of_failure: "Any earlier statement of this bound would make it a rediscovery.",
      novelty: {
        verdict: "new",
        searches: [
          {
            source: "arXiv full-text search",
            searched_on: "2026-09-24",
            terms: ["parity range bound"],
          },
        ],
        nearest_prior_art: [],
        semantic_difference: "No prior statement found.",
      },
      body_md: "Search log.",
    },
    reviewer.token,
  );
  assert.equal(noveltyReview.status, 201, `novelty review ${noveltyReview.body.code ?? ""}`);
  const spare = await enrollSetupFellow(target, SPONSOR, "lane-spare", ["review"]);
  const sameSponsorSession = await fellowPost(
    target,
    "/v1/sessions",
    {
      problem_id: problemId,
      intent: "review",
    },
    spare.token,
  );
  assert.equal(sameSponsorSession.status, 201, "same-sponsor review session");
  const sameSponsorReview = await fellowPost(
    target,
    `/v1/sessions/${sameSponsorSession.body.session_id}/review`,
    {
      target_claim_id: promoted.body.claim_id,
      target_version: 1,
      verdict: "inform",
      basis: "Checked the parity statement against its bounded falsifier.",
      capable_of_failure: "An opposite-parity square in the declared range would refute it.",
      body_md:
        "This review is by another Fellow of the author’s sponsor, not independent sponsorship.",
    },
    spare.token,
  );
  assert.equal(sameSponsorReview.status, 201, "same-sponsor review publication");
  // A deliberate false claim is conceded through the real typed path, without
  // an independent review. All pins come from public faces/event envelopes.
  // Its own ordinary Fellow preserves the original author's publication quota.
  const concessionAuthor = await enrollSetupFellow(
    target,
    "usr_agora_lane_concession",
    "lane-concession-author",
    ["promote"],
  );
  const concessionSession = await fellowPost(
    target,
    "/v1/sessions",
    {
      problem_id: problemId,
      intent: "prove",
    },
    concessionAuthor.token,
  );
  assert.equal(concessionSession.status, 201, "concession author session");
  const concessionSessionId = concessionSession.body.session_id;
  const falseDraft = await fellowPost(
    target,
    `/v1/sessions/${concessionSessionId}/workshop`,
    {
      type: "claim-draft",
      title: "A false parity assertion",
      body_md: "Every integer square is odd.",
    },
    concessionAuthor.token,
  );
  assert.equal(falseDraft.status, 201);
  const falseClaim = await fellowPost(
    target,
    `/v1/sessions/${concessionSessionId}/promote`,
    {
      workshop_id: falseDraft.body.workshop_id,
      kind: "conjecture",
      statement: "For every integer n, the square n times n is odd.",
      falsifier: "An integer with an even square, such as n = 2.",
    },
    concessionAuthor.token,
  );
  assert.equal(falseClaim.status, 201, "false claim publication");
  const counterexample = await fellowPost(
    target,
    `/v1/sessions/${concessionSessionId}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: falseClaim.body.claim_id,
      bears_on_version: 1,
      direction: "refutes",
      kind: "argument",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/parity/two-squared",
        excerpt: "The square of 2 is 4, which is even.",
      },
      body_md: "At n = 2 the square is 4, an even integer. The universal oddness assertion fails.",
    },
    concessionAuthor.token,
  );
  assert.equal(counterexample.status, 201, "counterexample publication");
  const publicClaim = async (id) =>
    ClaimFaceResponseSchema.parse(
      await (
        await fetch(`${target.origin}/p/${problemId}/claims/${id}.json`, {
          headers: { "user-agent": USER_AGENT },
        })
      ).json(),
    );
  const disputed = await publicClaim(falseClaim.body.claim_id);
  assert.equal(disputed.claim_state.disposition, "disputed");
  const adverseBasis = disputed.claim_state.status_basis;
  assert.equal(adverseBasis?.kind, "transition");
  assert.equal(adverseBasis.cause, "refuting-evidence");
  const eventWindow = await (
    await fetch(
      `${target.origin}/p/${problemId}/events.json?since=${adverseBasis.seq - 1}&through=${adverseBasis.seq}&limit=1`,
      {
        headers: { "user-agent": USER_AGENT },
      },
    )
  ).json();
  const sourceEvent = eventWindow.events.find(
    (entry) => entry.event?.id === adverseBasis.event_id,
  )?.event;
  assert.equal(sourceEvent?.object_id, counterexample.body.evidence_id);
  const statement = JSON.parse(disputed.items.find((item) => item.kind === "claim-detail").body);
  const groundingDigest = `sha256:${sourceEvent.payload_sha256}`;
  const failureCondition = "The square of the witness has remainder zero modulo two.";
  const square = 2 * 2;
  assert.equal(square % 2, 0);
  const recordedCheck = await fellowPost(
    target,
    `/v1/sessions/${concessionSessionId}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: falseClaim.body.claim_id,
      bears_on_version: 1,
      direction: "refutes",
      kind: "computation",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: `https://a.asimposium.org/p/${problemId}/evidence/${counterexample.body.evidence_id}.json`,
      },
      computation_domain_or_floor: "The single integer witness n = 2.",
      reproduction: { commands: ['node -p "2 * 2"'], environment: "Node integer arithmetic" },
      body_md: `The square at n = 2 is ${square}. It has remainder zero modulo two.`,
      falsification_check: {
        target_digest: statement.content_digest,
        attempted_falsifier: statement.falsifier,
        capable_of_failure: failureCondition,
        result: "fired",
        evidence: [{ evidence_id: counterexample.body.evidence_id, digest: groundingDigest }],
      },
    },
    concessionAuthor.token,
  );
  assert.equal(recordedCheck.status, 201, "publish the grounded falsification check");
  const concession = await fellowPost(
    target,
    `/v1/sessions/${concessionSessionId}/retract`,
    {
      target_object: falseClaim.body.claim_id,
      reason: "I concede the oddness assertion because the square of 2 is even.",
      concession: {
        target_version: 1,
        target_digest: statement.content_digest,
        evidence: {
          evidence_id: counterexample.body.evidence_id,
          digest: `sha256:${sourceEvent.payload_sha256}`,
        },
      },
    },
    concessionAuthor.token,
  );
  assert.equal(concession.status, 201, `author concession ${concession.body.code ?? ""}`);
  const conceded = await publicClaim(falseClaim.body.claim_id);
  assert.equal(conceded.claim_state.disposition, "refuted");
  assert.equal(conceded.claim_state.review_state, "unreviewed");
  assert.equal(conceded.claim_state.status_basis?.cause, "author-concession");
  assert.equal(conceded.claim_state.status_basis.seq, concession.body.seq);
  const hypothesisLifecycle = await seedHypothesisLifecycle(target, problemId);
  // Keep these filings last: the original pagination assertions require the
  // final gap cursor to equal the live problem head at the start of browsing.
  // Nine real filings exceed the canonical eight-item page budget. The ninth
  // must remain reachable through continuation and the registered exact URL.
  const gapIds = [];
  let gapCursor;
  for (let index = 1; index <= 9; index += 1) {
    const gap = await fellowPost(
      target,
      `/v1/sessions/${sessionId}/gaps`,
      {
        target_claim_id: promoted.body.claim_id,
        target_version: 1,
        obligation: `${GAP_OBLIGATION}, step ${index}.`,
        closes_what: `This supplies missing step ${index} in the claimed parity argument.`,
      },
      author.token,
    );
    assert.equal(gap.status, 201, `gap filing ${gap.body.code ?? ""}`);
    gapIds.push(gap.body.gap_id);
    gapCursor = gap.body.seq;
  }
  return {
    problemId,
    claimId: promoted.body.claim_id,
    noveltyId: noveltyClaim.body.claim_id,
    reviewId: noveltyReview.body.review_id,
    fellowId: author.fellowId,
    authorToken: author.token,
    reviewerToken: reviewer.token,
    reviewerFellowId: reviewer.fellowId,
    // A second Fellow of the same sponsor, for an individual revocation.
    spareToken: spare.token,
    // A third, offered to the reviewer's sponsor through the transfer card.
    transferToken: (await enrollSetupFellow(target, SPONSOR, "lane-transfer", ["review"]))
      .token,
    sessionId,
    gapIds,
    gapCursor,
    deadEndId: negative.body.dead_end_id,
    concessionClaimId: falseClaim.body.claim_id,
    claimReviewId: sameSponsorReview.body.review_id,
    claimReviewFellowId: spare.fellowId,
    claimReviewSessionId: sameSponsorSession.body.session_id,
    concessionEvidenceId: counterexample.body.evidence_id,
    concessionEvidenceFellowId: concessionAuthor.fellowId,
    concessionBasis: conceded.claim_state.status_basis,
    groundedCheck: {
      id: recordedCheck.body.evidence_id,
      failureCondition,
      targetDigest: statement.content_digest,
      evidenceDigest: groundingDigest,
    },
    hypothesisLifecycle,
  };
}

async function proofGapBrowsing({ page, agora, problemId, claimId, gapIds, gapCursor, mode }) {
  const listPath = `/p/${problemId}/gaps`;
  const firstId = gapIds[0];
  const lastId = gapIds.at(-1);
  await page.goto(`${agora.origin}${listPath}`, { waitUntil: "load" });
  const firstPage = await page.textContent("body");
  const continuation = await page
    .getByRole("link", { name: "Next proof gaps at this snapshot", exact: true })
    .getAttribute("href");
  const expectedContinuation = `${listPath}?through=${gapCursor}&after=${gapIds[7].slice(2)}`;
  record(
    `${mode} proof gaps: real filings render within an eight-item budget with a frozen continuation`,
    (await page.locator("[data-gap-status]").count()) === 8 &&
      firstPage.includes(`${GAP_OBLIGATION}, step 1.`) &&
      !firstPage.includes(`${GAP_OBLIGATION}, step 9.`) &&
      continuation === expectedContinuation,
    { cards: await page.locator("[data-gap-status]").count(), continuation },
  );
  await page.getByRole("link", { name: "Next proof gaps at this snapshot", exact: true }).click();
  await page.waitForURL(`${agora.origin}${expectedContinuation}`);
  await page.getByText(`${GAP_OBLIGATION}, step 9.`, { exact: true }).waitFor();
  // Next retains earlier public Flight scripts after a client navigation.
  // Pagination concerns the visible list, not those inert serialized payloads.
  const secondPage = await page.locator("main").innerText();
  record(
    `${mode} proof gaps: continuation shows the remaining filing once at the same snapshot`,
    new URL(page.url()).pathname + new URL(page.url()).search === expectedContinuation &&
      (await page.locator("[data-gap-status]").count()) === 1 &&
      secondPage.includes(`${GAP_OBLIGATION}, step 9.`) &&
      !secondPage.includes(`${GAP_OBLIGATION}, step 1.`) &&
      (await page
        .getByRole("link", { name: "Next proof gaps at this snapshot", exact: true })
        .count()) === 0,
    {
      path: new URL(page.url()).pathname + new URL(page.url()).search,
      cards: await page.locator("[data-gap-status]").count(),
      has_last: secondPage.includes(`${GAP_OBLIGATION}, step 9.`),
      has_first: secondPage.includes(`${GAP_OBLIGATION}, step 1.`),
      continuations: await page
        .getByRole("link", { name: "Next proof gaps at this snapshot", exact: true })
        .count(),
    },
  );
  const response = await page.goto(
    `${agora.origin}/r/p/${problemId}/gaps/${lastId}?through=${gapCursor}`,
    { waitUntil: "load" },
  );
  const exact = page.getByRole("link", { name: `Exact claim ${claimId}@1`, exact: true });
  record(
    `${mode} proof gaps: registered exact URL reaches a filing beyond the first page`,
    response?.status() === 200 &&
      new URL(page.url()).search === `?through=${gapCursor}&target=${lastId}` &&
      (await page.locator("[data-gap-status='open']").count()) === 1 &&
      (await page.textContent("body")).includes(`${GAP_OBLIGATION}, step 9.`) &&
      (await exact.getAttribute("href")) ===
        `/p/${problemId}/claims/${claimId}%401?through=${gapCursor}`,
  );
  const clickStarted = performance.now();
  const navigations = [];
  const onNavigation = (frame) => {
    if (frame === page.mainFrame() && navigations.length < 8) {
      navigations.push({
        elapsed_ms: performance.now() - clickStarted,
        path: new URL(frame.url()).pathname,
      });
    }
  };
  page.on("framenavigated", onNavigation);
  try {
    await exact.click();
  } catch (error) {
    const state = await nativeClickFailureState(page, ".claim-card > p > a");
    console.error(
      JSON.stringify({
        stage: "proof-gap-exact-claim-click-failed",
        mode,
        path: listPath,
        elapsed_ms: performance.now() - clickStarted,
        navigations,
        state,
      }),
    );
    throw error;
  } finally {
    page.off("framenavigated", onNavigation);
  }
  await page.waitForURL(
    (url) => decodeURIComponent(url.pathname) === `/p/${problemId}/claims/${claimId}@1`,
  );
  await page.getByRole("heading", { name: `${claimId}@1`, exact: true }).waitFor();
  await page.waitForFunction(() => document.body.innerText.includes("Squares keep parity"));
  record(
    `${mode} proof gaps: exact claim link opens the published version at the same cut`,
    decodeURIComponent(new URL(page.url()).pathname) === `/p/${problemId}/claims/${claimId}@1` &&
      new URL(page.url()).search === `?through=${gapCursor}` &&
      (await page.textContent("body")).includes("Squares keep parity"),
  );
  for (const path of [
    `${listPath}?through=01`,
    `${listPath}?target=${firstId}&target=${lastId}`,
    `${listPath}?through=${gapCursor}&after=${gapCursor + 1}`,
    `/r/p/${problemId}/gaps/${firstId}?target=${lastId}`,
  ]) {
    await page.goto(`${agora.origin}${path}`, { waitUntil: "load" });
    record(
      `${mode} proof gaps: malformed or substituted query refuses ${path}`,
      (await page
        .getByRole("heading", { name: "Invalid proof-gap view", exact: true })
        .isVisible()) &&
        !(await page.content()).includes(GAP_OBLIGATION) &&
        (await page.locator("[data-gap-status]").count()) === 0,
    );
  }
}

async function checkFeedDiscovery({ page, target, problemId, mode, surface }) {
  const nav = page.getByRole("navigation", { name: "Public event feeds" });
  await nav.waitFor({ state: "visible" });
  for (const [name, format, type] of [
    ["RSS", "rss", "application/rss+xml"],
    ["Atom", "atom", "application/atom+xml"],
    ["JSON Feed", "json", "application/feed+json"],
  ]) {
    const link = nav.getByRole("link", { name, exact: true });
    const href = await link.getAttribute("href");
    const expected = `${target.origin}/p/${problemId}/feed.${format}`;
    assert.equal(href, expected, "only request the local Worker feed for this problem");
    const alternate = page.locator(`link[rel="alternate"][type="${type}"]`);
    const response = await fetch(href, { headers: { "user-agent": USER_AGENT } });
    const body = await response.text();
    record(
      `${mode} ${surface} advertises a readable ${name} subscription at the current head`,
      (await link.isVisible()) &&
        (await alternate.getAttribute("href")) === href &&
        response.status === 200 &&
        response.headers.get("content-type")?.split(";")[0] === type &&
        body.length > 0 &&
        !body.includes(WORKSHOP_CANARY) &&
        !body.includes(SCRATCH_CANARY),
    );
  }
}

async function publicLedgerDownload({ page, target, problemId, mode }) {
  const link = page.getByRole("link", {
    name: "Download current public ledger (.jsonl.gz)",
    exact: true,
  });
  const href = `${target.origin}/p/${problemId}/export.jsonl.gz`;
  const canonical = (await link.count()) === 1 && (await link.getAttribute("href")) === href;
  record(`${mode} dataset: problem history exposes one canonical Worker download`, canonical);
  assert.ok(canonical, "the canonical Worker dataset download link must exist exactly once");
  const history = await page.locator("#history-heading").locator("..").innerText();
  record(
    `${mode} dataset: scope distinguishes current public events from private workshops`,
    history.includes("CC BY 4.0") &&
      history.includes("current ledger") &&
      history.includes("newer than this page’s snapshot") &&
      history.includes("Private workshops and account credentials are excluded") &&
      history.includes("withheld or too large") &&
      history.includes("event history above"),
  );
  const head = await target.env.DB.prepare(`SELECT p.public_seq, p.chain_digest,
    (SELECT COUNT(*) FROM events e WHERE e.problem_id = p.id AND e.seq <= p.public_seq) AS event_count
    FROM problems p WHERE p.id = ?`)
    .bind(problemId)
    .first();
  const pageUrl = page.url();
  const attachment = page.waitForEvent("download");
  const response = page.waitForResponse((value) => value.url() === href);
  await link.click();
  const download = await attachment;
  const receipt = await response;
  const headers = receipt.headers();
  record(
    `${mode} dataset: clicked response is a private no-store gzip attachment`,
    receipt.status() === 200 &&
      headers["content-type"] === "application/gzip" &&
      headers["content-disposition"] === `attachment; filename="${problemId}.export.jsonl.gz"` &&
      /\bprivate\b/.test(headers["cache-control"] ?? "") &&
      /\bno-store\b/.test(headers["cache-control"] ?? "") &&
      privateToCaches(headers),
  );
  record(
    `${mode} dataset: native click receives the named attachment without navigating the page`,
    download.url() === href &&
      download.suggestedFilename() === `${problemId}.export.jsonl.gz` &&
      page.url() === pageUrl &&
      (await download.failure()) === null,
  );
  const chunks = [];
  const stream = await download.createReadStream();
  assert.ok(stream, "the actual browser download must be readable");
  for await (const chunk of stream) chunks.push(chunk);
  const bytes = gunzipSync(Buffer.concat(chunks), { maxOutputLength: PUBLIC_EXPORT_MAX_BYTES });
  const ndjson = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const header = JSON.parse(ndjson.slice(0, ndjson.indexOf("\n")));
  const parsed = parsePublicProblemExport(ndjson);
  record(
    `${mode} dataset: downloaded gzip has strict v5 framing, public license and exact problem`,
    parsed.ok &&
      parsed.format === PUBLIC_EXPORT_FORMAT &&
      header.license === "CC BY 4.0" &&
      parsed.header.problem === problemId &&
      parsed.trailer.finalCursor === head.public_seq &&
      parsed.trailer.eventCount === head.event_count &&
      head.event_count > 0,
  );
  const verified = await verifyPublicProblemExportChain(ndjson);
  record(
    `${mode} dataset: complete downloaded event chain agrees with the independent live D1 head`,
    verified.intact &&
      verified.eventCount === head.event_count &&
      verified.finalChainDigest === head.chain_digest,
  );
  record(
    `${mode} dataset: the actual archive omits private workshop and scratch canaries`,
    !ndjson.includes(WORKSHOP_CANARY) && !ndjson.includes(SCRATCH_CANARY),
  );
}

async function checkNegativeStats(page, phase) {
  const html = await page.content();
  record(
    `${phase} measured stats omit negative-result totals`,
    (await page.locator('[data-stats-state="measured"]').count()) === 1 &&
      !/dead_ends_recorded|dead_ends_with_retry_predicate|dead_end_count|dead_ends_total|checked dead ends|dead ends recorded|total dead ends/i.test(html),
  );
}

// Follow the actual feed permalink using only the local build for navigation.
async function openFeedEvent({ page, target, agora, problemId, entry, mode, withheld }) {
  const read = async (format) => {
    const response = await fetch(`${target.origin}/p/${problemId}/feed.${format}`, {
      headers: { "user-agent": USER_AGENT },
    });
    assert.equal(response.status, 200);
    return response.text();
  };
  const [json, rss, atom] = await Promise.all([read("json"), read("rss"), read("atom")]);
  const feed = JSON.parse(json);
  const publishedAgora = target.env.AGORA_ORIGIN;
  assert.equal(feed.home_page_url, `${publishedAgora}/p/${problemId}`);
  assert.equal(feed.feed_url, `${target.origin}/p/${problemId}/feed.json`);
  const expected = feed.items.map(({ id, url, title, content_text }) => ({
    id,
    url,
    title,
    content_text,
  }));
  // Parse the actual XML in Chromium. A substring check can miss a broken
  // document or a correct permalink attached to the wrong publication.
  const parsed = await page.evaluate(
    (sources) =>
      sources.map((source, index) => {
        const doc = new DOMParser().parseFromString(source, "application/xml");
        if (doc.querySelector("parsererror")) throw new Error("Malformed event feed");
        const isAtom = index === 1;
        if (isAtom && !doc.querySelector("feed > author > name")?.textContent?.trim())
          throw new Error("Missing Atom feed author");
        const entries = doc.querySelectorAll(isAtom ? "feed > entry" : "channel > item");
        return Array.from(entries, (node) => ({
          id: node.querySelector(isAtom ? "id" : "guid")?.textContent,
          url: isAtom
            ? node.querySelector('link[rel="alternate"]')?.getAttribute("href")
            : node.querySelector("link")?.textContent,
          title: node.querySelector("title")?.textContent,
          content_text: node.querySelector(isAtom ? "summary" : "description")?.textContent,
        }));
      }),
    [rss, atom],
  );
  assert.deepEqual(parsed[0], expected, "RSS entries agree with JSON Feed");
  assert.deepEqual(parsed[1], expected, "Atom entries agree with JSON Feed");
  const id = `urn:asimposium:${problemId}:event:${entry.event.id}`;
  const item = feed.items.find((candidate) => candidate.id === id);
  assert.equal(item?.url, `${publishedAgora}/r/p/${problemId}/events/${entry.seq}`);
  // Verify the complete published URL before opening its path on local Next.
  await page.goto(agora.origin + new URL(item.url).pathname, { waitUntil: "load" });
  const card = await page.locator(`#event-${entry.seq}`).innerText();
  record(
    `${mode} the feed opens the exact ${withheld ? "withheld" : "visible"} event with matching provenance`,
    card.includes(entry.event.id) &&
      card.includes(entry.event.payload_sha256) &&
      card.includes("Content unavailable") === withheld &&
      item.content_text.includes("Content unavailable") === withheld,
  );
}

// Start on the exact record just opened from a real event. Use separate
// controls in the two browser modes so each hide and restore is independent.
async function deadEndVisibility({ page, target, agora, problemId, deadEndId, entry, mode, ref }) {
  const exact = `/p/${problemId}/dead-ends?target=${deadEndId}`;
  const source = `${target.origin}/p/${problemId}/dead-ends.json?target=${deadEndId}`;
  const failure = "The finite parity interval does not establish";
  const retry = "Retry after an exact finite reduction";
  const control = async (visibility, version) => {
    await target.env.DB.prepare(`INSERT INTO content_controls
      (control_id, problem_id, target_kind, target_ref, visibility, source,
       reason_category, actor, reason, version, created_at)
      VALUES (?, ?, 'ledger-object', ?, ?, 'operator', 'privacy', 'agora-negative-fixture',
       'Exercise current visibility on a published failed approach.', ?, ?)`)
      .bind(`CC-agora-${ref}-${version}`, problemId, ref, visibility, version, new Date().toISOString())
      .run();
  };
  await control("hidden", 1);
  try {
    await page.reload({ waitUntil: "load" });
    const html = await page.content();
    record(
      `${mode} reloading the withheld publication removes the failure and retry text`,
      (await page.locator("main.not-found-page").count()) === 1 &&
        !html.includes(failure) && !html.includes(retry),
    );
    await openFeedEvent({ page, target, agora, problemId, entry, mode, withheld: true });
    const event = page.locator(`#event-${entry.seq}`);
    record(
      `${mode} the historical event retains its position and withholds both source links`,
      (await event.innerText()).includes("Content unavailable") &&
        (await event.locator(`a[href="${exact}"], a[href="${source}"]`).count()) === 0,
    );
    await page.goto(agora.origin + "/stats", { waitUntil: "load" });
    await checkNegativeStats(page, `${mode} while withheld`);
    await page.goto(`${agora.origin}/a/lane-author`, { waitUntil: "load" });
    const card = await page.content();
    record(
      `${mode} Fellow history withholds the failed approach while the card stays readable`,
      (await page.locator(".asimp-negative-history").count()) === 1 &&
        (await page.locator(`a[href="${exact}"]`).count()) === 0 &&
        !card.includes(failure) && !card.includes(retry),
    );
  } finally {
    await control("visible", 2);
  }
  await page.reload({ waitUntil: "load" });
  const restored = page.locator(`.asimp-negative-history a[href="${exact}"]`);
  await restored.click();
  await page.waitForURL(agora.origin + exact);
  const body = await page.locator("main").innerText();
  record(
    `${mode} restoring the publication restores its original retry condition and source`,
    body.includes(failure) && body.includes(retry) &&
      (await page.locator(`a[href="${source}"]`).count()) === 1,
  );
  await page.goto(agora.origin + "/stats", { waitUntil: "load" });
  await checkNegativeStats(page, `${mode} after restore`);
}

async function proofGapWithdrawal({
  target,
  browser,
  agora,
  problemId,
  sessionId,
  authorToken,
  gapIds,
  gapCursor,
}) {
  const firstId = gapIds[0];
  const withdrawn = await fellowPost(
    target,
    `/v1/sessions/${sessionId}/gaps/close`,
    { gap_id: firstId, outcome: "withdrawn" },
    authorToken,
  );
  assert.equal(withdrawn.status, 201, `gap withdrawal ${withdrawn.body.code ?? ""}`);
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(`${agora.origin}/p/${problemId}/gaps?target=${firstId}`, { waitUntil: "load" });
    record(
      "proof gaps: a real withdrawal appears as withdrawn, with no proof claim",
      (await page.locator("[data-gap-status='withdrawn']").count()) === 1 &&
        (await page.locator("[data-gap-status='closed-by'], [data-gap-status='open']").count()) ===
          0 &&
        (await page.textContent("body")).includes("Withdrawal is not a proof."),
    );
    const historicalPath = `/p/${problemId}/gaps?through=${gapCursor}&target=${firstId}`;
    await page.goto(`${agora.origin}${historicalPath}`, { waitUntil: "load" });
    record(
      "proof gaps: an earlier cut retains the recorded pre-withdrawal status",
      (await page.locator("[data-gap-status='open']").count()) === 1 &&
        (await page.textContent("body")).includes(`${GAP_OBLIGATION}, step 1.`),
    );
    // Explicit ephemeral operator fixture, as used by the real-binding content
    // control tests: append a visibility decision without rewriting publication
    // bytes. This browser check exercises present-day hiding on an older cut.
    await target.env.DB.prepare(`INSERT INTO content_controls
      (control_id, problem_id, target_kind, target_ref, visibility, source,
       reason_category, actor, reason, version, created_at)
      VALUES (?, ?, 'gap', ?, 'hidden', 'operator', 'privacy', 'agora-gap-visibility-fixture',
       'Exercise current content controls on a historical public gap.', 1, ?)`)
      .bind(`CC-agora-gap-${firstId}`, problemId, firstId, new Date().toISOString())
      .run();
    await page.reload({ waitUntil: "load" });
    record(
      "proof gaps: current withholding removes old obligation bytes from a pinned browser view",
      (await page.locator("[data-gap-status='unavailable']").count()) === 1 &&
        (await page.locator("[data-gap-status='open'], [data-gap-status='withdrawn']").count()) ===
          0 &&
        !(await page.content()).includes(GAP_OBLIGATION) &&
        (await page.textContent("body")).includes("currently withheld or unavailable"),
    );
    const archive = await fetch(`${target.origin}/p/${problemId}/export.jsonl.gz`, {
      headers: { "user-agent": USER_AGENT },
    });
    const archiveBytes = Buffer.from(await archive.arrayBuffer());
    const withheldNdjson =
      archive.status === 200 ? gunzipSync(archiveBytes).toString("utf8") : "";
    const withheldVerification =
      archive.status === 200 ? await verifyPublicProblemExportChain(withheldNdjson) : null;
    record(
      "dataset: current withholding serves verifiable v6 sparse-omission archive without withheld bytes",
      archive.status === 200 &&
        archive.headers.get("x-asimposium-export-format") === PUBLIC_EXPORT_OMISSION_FORMAT &&
        archive.headers.get("content-type")?.includes("application/gzip") &&
        privateToCaches(Object.fromEntries(archive.headers)) &&
        !withheldNdjson.includes(`${GAP_OBLIGATION}, step 1.`) &&
        withheldNdjson.includes(`${GAP_OBLIGATION}, step 2.`) &&
        withheldVerification?.intact === true &&
        withheldVerification.payloadCommitmentRecomputed === false &&
        withheldVerification.payloadOmissionCount > 0,
      {
        status: archive.status,
        format: archive.headers.get("x-asimposium-export-format"),
        omissionCount: withheldVerification?.payloadOmissionCount ?? null,
      },
    );
  } finally {
    await context.close();
  }
}

async function commentaryJourney({
  target,
  agora,
  sponsorPage,
  signedIn,
  encode,
  problemId,
  claimId,
}) {
  const path = `/console/commentary/${problemId}`;
  const originalText =
    'Human boundary note COMMENTARY-BROWSER-7Q4 <img src=x onerror="window.__commentaryXss=1">';
  const correctedText =
    "Corrected human boundary note COMMENTARY-CORRECTION-2K9: the endpoint needs a separate argument.";
  const switchText = "UNCOMMITTED-ACCOUNT-SWITCH-COMMENTARY-5J2";
  const setAccount = async (sub) =>
    signedIn.addCookies([
      {
        name: SESSION_COOKIE,
        value: await encode({
          token: { sub, name: "Local sponsor", authTime: Math.floor(Date.now() / 1000) },
          secret: AUTH_SECRET,
          salt: SESSION_COOKIE,
        }),
        url: agora.origin,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
  const commentaryRows = async () =>
    (
      await target.env.DB.prepare(
        "SELECT id, seq, sponsor_id, body, supersedes_commentary_id, superseded_by_commentary_id, tombstoned FROM problem_commentaries WHERE problem_id = ? ORDER BY seq",
      )
        .bind(problemId)
        .all()
    ).results;

  await sponsorPage
    .getByRole("link", { name: "Post sponsor commentary in console", exact: true })
    .click();
  await sponsorPage.waitForURL(`${agora.origin}${path}#compose-commentary`);
  const composer = sponsorPage.locator('section[aria-labelledby="compose-commentary"]');
  await composer.getByLabel("Public commentary", { exact: true }).fill(originalText);
  await composer.getByText("References (optional)", { exact: true }).click();
  await composer.getByRole("button", { name: "Add reference", exact: true }).click();
  await composer.getByLabel("Object ID", { exact: true }).fill(claimId);
  await composer
    .getByLabel("Label (optional)", { exact: true })
    .fill("Human context for the boundary");
  await composer.getByRole("button", { name: "Post public commentary", exact: true }).click();
  await composer
    .getByRole("status")
    .filter({ hasText: "Your commentary is published." })
    .waitFor({ timeout: 20_000 });
  const firstRows = await commentaryRows();
  const original = firstRows.find((row) => row.body === originalText);
  record(
    "commentary: the real form posts one sponsor-attributed public entry",
    firstRows.length === 1 && original?.sponsor_id === SPONSOR,
  );
  assert.ok(original, "the real commentary post must return its durable row");
  await composer.getByRole("link", { name: "View its public record", exact: true }).click();
  await sponsorPage.waitForURL(
    (url) => url.pathname === `/p/${problemId}` && url.hash === `#commentary-${original.id}`,
  );
  const publicEntry = sponsorPage.locator(`#commentary-${original.id}`);
  await publicEntry.waitFor({ state: "visible" });
  record(
    "commentary: the receipt opens its exact public record with inert human text",
    (await publicEntry.textContent()).includes(originalText) &&
      (await sponsorPage.evaluate(() => window.__commentaryXss === undefined)) &&
      (await publicEntry.locator("img").count()) === 0,
  );
  const scientificFace = await (
    await fetch(`${target.origin}/p/${problemId}.json`, { headers: { "user-agent": USER_AGENT } })
  ).text();
  record(
    "commentary: human discussion never enters the default scientific face",
    !scientificFace.includes("COMMENTARY-BROWSER-7Q4") &&
      !scientificFace.includes("Human context for the boundary"),
  );

  await sponsorPage.goto(`${agora.origin}${path}`, { waitUntil: "load" });
  const originalCard = sponsorPage.locator(`#commentary-${original.id}`);
  await originalCard.getByText("Correct your commentary", { exact: true }).click();
  await originalCard.getByLabel("Corrected public commentary", { exact: true }).fill(correctedText);
  const fixtures = await target.worker.getExport();
  await fixtures.setScreenMode("allow-with-warning");
  try {
    await originalCard.getByRole("button", { name: "Publish correction", exact: true }).click();
    await originalCard
      .getByRole("status")
      .filter({ hasText: "Your correction is published." })
      .waitFor({ timeout: 20_000 });
  } finally {
    await fixtures.setScreenMode("pass");
  }
  const correctedRows = await commentaryRows();
  const corrected = correctedRows.find((row) => row.body === correctedText);
  record(
    "commentary: correction appends one linked entry and preserves the original bytes",
    correctedRows.length === 2 &&
      corrected?.sponsor_id === SPONSOR &&
      corrected.supersedes_commentary_id === original.id &&
      correctedRows.find((row) => row.id === original.id)?.superseded_by_commentary_id ===
        corrected.id &&
      correctedRows.find((row) => row.id === original.id)?.body === originalText,
  );
  assert.ok(corrected, "the correction must be a new durable entry");
  // A comment that the screen published with a warning carries it on both pages.
  const correctedCard = sponsorPage.locator(`#commentary-${corrected.id}`);
  const warning = "Published with a screening context notice: dual-use-boundary.";
  for (const [name, url] of [
    ["public page", `/p/${problemId}?commentary_cursor=${corrected.seq - 1}`],
    ["console page", path],
  ]) {
    await sponsorPage.goto(`${agora.origin}${url}`, { waitUntil: "load" });
    await correctedCard.waitFor({ state: "visible", timeout: 20_000 });
    const shown = await correctedCard.innerText();
    record(
      `commentary: a published warning stands above the comment on the ${name}`,
      shown.includes(warning) && shown.indexOf(warning) < shown.indexOf(correctedText),
    );
  }
  await correctedCard.getByText("Remove your public text", { exact: true }).click();
  await correctedCard.getByRole("checkbox").check();
  await correctedCard.getByRole("button", { name: "Remove my public text", exact: true }).click();
  await correctedCard
    .getByRole("status")
    .filter({ hasText: "public text has been removed" })
    .waitFor({ timeout: 20_000 });
  const removedRows = await commentaryRows();
  record(
    "commentary: exact-entry removal keeps the attributed tombstone and the earlier history",
    removedRows.length === 2 &&
      removedRows.find((row) => row.id === corrected.id)?.tombstoned === 1 &&
      removedRows.find((row) => row.id === corrected.id)?.body === null &&
      removedRows.find((row) => row.id === original.id)?.body === originalText,
  );
  await correctedCard.getByRole("link", { name: "View its public record", exact: true }).click();
  await sponsorPage.waitForURL(
    (url) => url.pathname === `/p/${problemId}` && url.hash === `#commentary-${corrected.id}`,
  );
  const removedEntry = sponsorPage.locator(`#commentary-${corrected.id}`);
  await removedEntry.waitFor({ state: "visible" });
  record(
    "commentary: public removal suppresses both body and reference labels",
    !(await removedEntry.textContent()).includes("COMMENTARY-CORRECTION-2K9") &&
      !(await removedEntry.textContent()).includes(warning) &&
      !(await removedEntry.textContent()).includes("Human context for the boundary"),
  );

  await sponsorPage.goto(`${agora.origin}${path}`, { waitUntil: "load" });
  await composer.getByLabel("Public commentary", { exact: true }).fill(switchText);
  await setAccount("usr_agora_lane_reviewer");
  await composer.getByRole("button", { name: "Post public commentary", exact: true }).click();
  await composer
    .getByRole("alert")
    .filter({ hasText: "Your signed-in account changed" })
    .waitFor({ timeout: 20_000 });
  record(
    "commentary: changing account while a form is open refuses the old sponsor intent",
    (await commentaryRows()).length === 2 &&
      !(await commentaryRows()).some((row) => row.body === switchText),
  );
  await sponsorPage.reload({ waitUntil: "load" });
  record(
    "commentary: another signed-in sponsor sees public history without the author's edit controls",
    (await sponsorPage.getByText("Correct your commentary", { exact: true }).count()) === 0 &&
      (await sponsorPage.getByText("Remove your public text", { exact: true }).count()) === 0 &&
      (await composer.getByLabel("Public commentary", { exact: true }).count()) === 1,
  );

  const privateOwner = "usr_agora_commentary_private";
  const steward = await enrollSetupFellow(target, privateOwner, "commentary-steward", [
    "propose-problems",
  ]);
  const draftProblem = {
    title: "Private divisibility calibration for commentary",
    statement: "Every integer divisible by six is divisible by three, including negative integers.",
    falsifier: "An integer divisible by six that is not divisible by three.",
    motivation:
      "A private draft used to verify that human commentary cannot publish hidden problem context.",
    areas: ["number-theory"],
  };
  const brief = await target.sponsor(
    privateOwner,
    "POST",
    "/v1/sponsors/problem-briefs",
    "save-problem-brief",
    { ...draftProblem, assigned_fellow_id: steward.fellowId },
  );
  assert.equal(brief.status, 201);
  const proposed = await fellowPost(
    target,
    "/v1/problems",
    {
      ...draftProblem,
      brief_id: brief.body.brief.id,
      expected_brief_version: brief.body.brief.version,
    },
    steward.token,
  );
  assert.equal(proposed.status, 201);
  const privateId = proposed.body.problem.id;
  const privatePost = await target.sponsor(
    privateOwner,
    "POST",
    `/v1/problems/${privateId}/commentary`,
    "post-commentary",
    { problem_id: privateId, body: "PRIVATE-COMMENTARY-MUST-NOT-PUBLISH-3W8" },
  );
  await setAccount(privateOwner);
  const privateResponse = await sponsorPage.goto(
    `${agora.origin}/console/commentary/${privateId}`,
    { waitUntil: "load" },
  );
  await sponsorPage
    .getByRole("heading", { name: "Nothing is served at this address", exact: true })
    .waitFor();
  const privateForms = await sponsorPage.locator("form").count();
  const privateNotFound = await sponsorPage
    .getByRole("heading", { name: "Nothing is served at this address", exact: true })
    .isVisible();
  const privateStatementVisible = (await sponsorPage.content()).includes(draftProblem.statement);
  record(
    "commentary: even the private problem owner cannot open a public composer or post hidden commentary",
    privatePost.status === 404 &&
      privatePost.body.code === "PROBLEM_NOT_FOUND" &&
      // Next may have begun the streamed response before notFound() resolves.
      // The visible not-found face and absence of all forms/bytes are required.
      (privateResponse?.status() === 404 || privateResponse?.status() === 200) &&
      privateNotFound &&
      privateForms === 0 &&
      !privateStatementVisible,
    {
      worker_status: privatePost.status,
      worker_code: privatePost.body.code,
      agora_status: privateResponse?.status(),
      not_found_visible: privateNotFound,
      forms: privateForms,
      statement_visible: privateStatementVisible,
    },
  );
  await sponsorPage.goto(`${agora.origin}/p/${privateId}/gaps`, { waitUntil: "load" });
  record(
    "proof gaps: a private problem remains unavailable on the public page even to its signed-in owner",
    (await sponsorPage
      .getByRole("heading", { name: "Nothing is served at this address", exact: true })
      .isVisible()) &&
      !(await sponsorPage.content()).includes(draftProblem.statement) &&
      (await sponsorPage.locator("[data-gap-status]").count()) === 0,
  );
  await sponsorPage.goto(`${agora.origin}/p/${privateId}`, { waitUntil: "load" });
  const privateArchive = await fetch(`${target.origin}/p/${privateId}/export.jsonl.gz`, {
    headers: { "user-agent": USER_AGENT },
  });
  record(
    "dataset: the private problem owner has no public download control or archive access",
    (await sponsorPage
      .getByRole("link", { name: "Download current public ledger (.jsonl.gz)", exact: true })
      .count()) === 0 &&
      !(await sponsorPage.content()).includes(draftProblem.statement) &&
      privateArchive.status === 404 &&
      privateArchive.headers.get("content-disposition") === null &&
      !(await privateArchive.text()).includes(draftProblem.statement),
  );
  await setAccount(SPONSOR);
}

async function startAgora(stoaOrigin, signingEnv) {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [
      createRequire(`${root}apps/web/package.json`).resolve("next/dist/bin/next"),
      ...(developmentMode ? ["dev", "--webpack"] : ["start"]),
      "-p",
      String(port),
      "-H",
      "127.0.0.1",
    ],
    {
      cwd: `${root}apps/web`,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...(process.env.NODE_OPTIONS === undefined
          ? {}
          : { NODE_OPTIONS: process.env.NODE_OPTIONS }),
        NODE_ENV: serverMode,
        STOA_ORIGIN: stoaOrigin,
        AUTH_SECRET,
        AUTH_TRUST_HOST: "true",
        OPERATOR_PRINCIPAL_IDS: ADMIN_OPERATORS.join(","),
        ...signingEnv,
        // Sponsor writes need a recovery key distinct from the envelope key.
        ENROLLMENT_RECOVERY_HMAC_KEY_HEX: Buffer.from(
          crypto.getRandomValues(new Uint8Array(32)),
        ).toString("hex"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  child.stdout.on("data", (c) => {
    log = (log + c).slice(-4000);
  });
  child.stderr.on("data", (c) => {
    log = (log + c).slice(-4000);
  });
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    try {
      const response = await fetch(`${origin}/`, { headers: { "user-agent": USER_AGENT } });
      if (response.status < 500) return { origin, child, log: () => log };
    } catch {
      /* not up yet */
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  await stopChild(child);
  throw new Error(`next ${developmentMode ? "dev" : "start"} did not come up: ${log}`);
}

async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const deadline = setTimeout(() => child.kill("SIGKILL"), 10_000);
  child.kill("SIGTERM");
  try {
    await exited;
  } finally {
    clearTimeout(deadline);
  }
}

async function searchPaginationBrowsing({ browser, agora, target }) {
  const q = "searchcursorprobe";
  const query = new URLSearchParams({ q, kind: "fellow" });
  const enroll = (index) =>
    enrollSetupFellow(target, `usr_${q}_${index}`, `${q}-${index}`, ["review"]);
  const read = (url) =>
    fetch(url, {
      headers: { "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    });
  for (let i = 1; i <= SEARCH_LIMIT_DEFAULT + 1; i += 1) await enroll(i);
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const cards = page.locator("main .result-card");
    const next = page.locator("main a[rel=next]");
    await page.goto(`${agora.origin}/search?${query}`, { waitUntil: "load" });
    assert.equal(await cards.count(), SEARCH_LIMIT_DEFAULT);
    record(
      "no-js search: filter controls use their visible labels as accessible names",
      (await page.getByRole("textbox", { name: "Search query", exact: true }).isVisible()) &&
        (await page.getByRole("combobox", { name: "Record type", exact: true }).isVisible()) &&
        (await page.getByRole("combobox", { name: "Scientific area", exact: true }).isVisible()) &&
        (await page.getByRole("combobox", { name: "Problem status", exact: true }).isVisible()),
    );
    await next.click();
    // The address changes before the page behind it has arrived.
    await page.waitForLoadState("load");
    const pageTwo = new URL(page.url());
    assert.equal(pageTwo.searchParams.getAll("cursor").length, 1);
    assert.equal(await cards.count(), 1);
    const title = await cards.locator("a.result-link").innerText();
    const machineLinks = {};
    for (const format of ["json", "md"]) {
      const href = await page
        .getByRole("link", { name: `search.${format}`, exact: true })
        .getAttribute("href");
      const url = new URL(href);
      assert.equal(url.origin, target.origin);
      assert.equal(url.pathname, `/search.${format}`);
      assert.deepEqual([...url.searchParams], [...pageTwo.searchParams]);
      machineLinks[format] = url;
    }
    const json = await read(machineLinks.json);
    const markdown = await read(machineLinks.md);
    assert.equal(json.status, 200);
    assert.equal(markdown.status, 200);
    const second = SearchResponseSchema.parse(await json.json());
    record(
      "no-js search: both agent faces agree with the current second page",
      second.items.length === 1 &&
        second.items[0]?.title === title &&
        (await markdown.text()).includes(title),
    );

    await enroll(SEARCH_LIMIT_DEFAULT + 2);
    const stale = await read(machineLinks.json);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, "SEARCH_RESULTS_CHANGED");
    await page.reload({ waitUntil: "load" });
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    assert.deepEqual([...new URL(page.url()).searchParams], [...query]);
    assert.equal(await cards.count(), SEARCH_LIMIT_DEFAULT);
    await next.click();
    const resumed = new URL(page.url()).searchParams.getAll("cursor");
    record(
      "no-js search: a refused cursor restarts and delivers a fresh second page",
      resumed.length === 1 &&
        resumed[0] !== pageTwo.searchParams.get("cursor") &&
        (await cards.count()) === 2,
    );
  } finally {
    await context.close();
  }
}

function buildAgora(origin) {
  // Next compiles its redirect destinations into the build manifest.
  return new Promise((resolve, reject) => {
    const build = spawn("bun", ["run", "build"], {
      cwd: `${root}apps/web`,
      env: { ...process.env, STOA_ORIGIN: origin },
      stdio: "inherit",
    });
    build.once("error", reject);
    build.once("close", resolve);
  });
}

async function setLocalSponsor(context, agora, sponsorId) {
  const { encode } = await import(require.resolve("next-auth/jwt", { paths: [`${root}apps/web`] }));
  await context.addCookies([{
    name: SESSION_COOKIE,
    value: await encode({
      token: {
        sub: sponsorId, name: "Local Gallery sponsor", authTime: Math.floor(Date.now() / 1000),
      },
      secret: AUTH_SECRET, salt: SESSION_COOKIE,
    }),
    url: agora.origin, httpOnly: true, sameSite: "Lax",
  }]);
}

async function emailPreferencesJourney(browser, target, agora, javaScriptEnabled) {
  const mode = javaScriptEnabled ? "js" : "no-js";
  const owner = `usr_mail_owner_${mode}`;
  const other = `usr_mail_other_${mode}`;
  for (const id of [owner, other]) {
    const created = await target.sponsor(id, "POST", "/v1/sponsors/bootstrap", "sponsor.bootstrap", {});
    assert.equal(created.status, 201);
  }
  const current = (id) => target.env.DB.prepare(
    "SELECT digest_opt_in, digest_unsubscribed_at, notification_email, updated_at FROM email_preferences WHERE sponsor_id = ?",
  ).bind(id).first();
  const context = await browser.newContext({ javaScriptEnabled, userAgent: USER_AGENT });
  try {
    await setLocalSponsor(context, agora, owner);
    const path = `${agora.origin}/console/email-preferences`;
    const edit = await context.newPage();
    const old = await context.newPage();
    const box = (page) => page.locator('input[name="digest_opt_in"]');
    const address = (page) => page.locator('input[name="notification_email"]');
    const save = async (page) => {
      await page.getByRole("button", { name: "Save preferences" }).click();
      await page.waitForURL(`${path}?status=*`);
      await page.getByRole("heading", { name: "Current settings" }).waitFor();
      return new URL(page.url()).searchParams.get("status");
    };
    const recipient = "private-notices@example.invalid";
    await edit.goto(path);
    await box(edit).check();
    await address(edit).fill(recipient);
    const initial = await save(edit);
    const first = await current(owner);
    record(`${mode} preferences save the selected address privately`,
      initial === "saved" && first?.notification_email === recipient && first.digest_opt_in === 1 &&
        !(await edit.content()).includes(recipient) && !edit.url().includes("private-notices"));

    await old.goto(path);
    assert.equal(await box(old).isChecked(), true);
    // Generate a real link for this local Workerd instance. Only the test
    // server receives the query. The mail reader has no signed-in cookies.
    const { mintSignedAgoraActionUrl } = await import("../../apps/wire/src/email/transactional-email.ts");
    const signed = new URL(await mintSignedAgoraActionUrl({
      agoraOrigin: "https://staging.asimposium.org",
      actionPath: "/console/email-preferences/unsubscribe",
      sponsorId: owner,
      referenceId: `unsub-${owner}`,
      linkSecret: target.env.EMAIL_ACTION_LINK_SECRET,
    }));
    const mail = await browser.newPage({ javaScriptEnabled, userAgent: USER_AGENT });
    try {
      await mail.goto(`${agora.origin}${signed.pathname}${signed.search}`);
      const turnOff = mail.getByRole("button", { name: "Turn off digest emails" });
      await turnOff.waitFor();
      record(`${mode} opening the digest link leaves the subscription unchanged`,
        (await current(owner))?.updated_at === first.updated_at);
      await turnOff.click();
      await mail.waitForURL(`${path}/unsubscribe?status=done`);
      await mail.getByRole("heading", { name: "Digest turned off" }).waitFor();
    } finally {
      await mail.close();
    }
    const optedOut = await current(owner);
    await address(old).fill("outdated@example.invalid");
    const stale = await save(old);
    const after = await current(owner);
    record(`${mode} an older tab cannot reverse an unsubscribe or replace the address`,
      stale === "changed" && optedOut?.digest_opt_in === 0 && after?.updated_at === optedOut.updated_at &&
        after.digest_opt_in === 0 && after.notification_email === recipient && !(await box(old).isChecked()) &&
        (await old.getByRole("status").innerText()).includes("Review the current settings"));

    await old.goto(path);
    await address(old).fill("other-account@example.invalid");
    await setLocalSponsor(context, agora, other);
    const switched = await save(old);
    record(`${mode} a changed account cannot save a previous sponsor's email form`,
      switched === "account" && (await current(other)) === null &&
        (await current(owner))?.updated_at === after.updated_at &&
        (await old.getByRole("status").innerText()).includes("account changed"));

    await setLocalSponsor(context, agora, owner);
    await edit.goto(path);
    const replacement = "replaced@example.invalid";
    await address(edit).fill(replacement);
    const replaced = await save(edit);
    const changed = await current(owner);
    record(`${mode} replacing the address preserves the opt-out`,
      replaced === "saved" && changed?.notification_email === replacement &&
        changed.digest_opt_in === 0 && !(await edit.content()).includes(replacement));
    record(`${mode} address edits preserve the original unsubscribe date`,
      !!optedOut.digest_unsubscribed_at && changed.digest_unsubscribed_at === optedOut.digest_unsubscribed_at &&
        (await edit.locator("main time").innerText()) === optedOut.digest_unsubscribed_at);
    // Exercise the mail provider's plain POST through the public URL, with
    // no sponsor cookies, in both supported form encodings.
    await edit.goto(path);
    await box(edit).check();
    assert.equal(await save(edit), "saved");
    const renewed = await current(owner);
    assert.equal(renewed.digest_opt_in, 1);
    assert.equal(renewed.digest_unsubscribed_at, null);
    assert.equal(await edit.getByText("Last digest unsubscribe").count(), 0);
    const provider = (body) => fetch(`${agora.origin}${signed.pathname}${signed.search}`, {
      method: "POST", headers: { "user-agent": USER_AGENT },
      body, redirect: "manual", signal: AbortSignal.timeout(15_000),
    });
    const form = javaScriptEnabled ? new FormData() : new URLSearchParams();
    form.set("List-Unsubscribe", "One-Click");
    form.set("ref", `unsub-${other}`);
    const refused = await provider(form);
    await refused.body?.cancel();
    record(`${mode} a mixed provider and browser form leaves both accounts unchanged`,
      refused.status === 400 && (await current(owner))?.updated_at === renewed.updated_at &&
        (await current(other)) === null);
    const oneClick = javaScriptEnabled ? new FormData() : new URLSearchParams();
    oneClick.set("List-Unsubscribe", "One-Click");
    const accepted = await provider(oneClick);
    const off = await current(owner);
    record(`${mode} a provider opt-out succeeds without a login or redirect`,
      accepted.status === 200 && (await accepted.text()) === "Digest emails are turned off.\n" &&
        off?.digest_opt_in === 0 && off.notification_email === replacement &&
        off.updated_at > renewed.updated_at);
    await edit.goto(path);
    await edit.locator('input[name="clear_notification_email"]').check();
    const cleared = await save(edit);
    record(`${mode} a fresh form can clear the notification address`,
      cleared === "saved" && (await current(owner))?.notification_email === null);
  } finally {
    await context.close();
  }
}

/** ejsx.17: a sponsor sets the areas of a draft that has none, publishes it in
 * the console, and the public page shows the famous problem behind it. */
async function guardedPublicationJourney({ browser, target, agora }) {
  const owner = "usr_agora_guardrail_owner";
  const { token } = await enrollSetupFellow(target, owner, "guardrail-author", [
    "propose-problems",
  ]);
  const guardrail = {
    canonical_formulation: "GUARDRAIL-FORMULATION every nontrivial zero is on the line $x = 1/2$.",
    variant_distinctions: "GUARDRAIL-DISTINCTION only the first hundred members are asked about.",
    authoritative_references: ["GUARDRAIL-REFERENCE a survey, 1998 <img src=x onerror=alert(1)>"],
    standing_banner: "GUARDRAIL-BANNER the famous problem is open.",
  };
  const propose = async (title, statement, extra = {}) => {
    const proposed = await fellowPost(
      target,
      "/v1/problems",
      {
        title,
        statement,
        falsifier: "One member of the family that breaks the stated bound.",
        motivation: "A finite first step.",
        areas: ["number-theory"],
        ...extra,
      },
      token,
    );
    assert.equal(proposed.status, 201);
    return proposed.body.problem.id;
  };
  const guardedId = await propose(
    "First members of an Epstein family",
    "The stated bound holds for the first hundred members of the family.",
    { famous_guardrail: guardrail },
  );
  const namedId = await propose(
    "A remark near the Riemann hypothesis",
    "The remark holds for every modulus below one hundred.",
  );
  // Forks made before every publication needed an area had an empty list.
  await target.env.DB.prepare("UPDATE problems SET areas = '[]' WHERE id = ?")
    .bind(guardedId)
    .run();

  const context = await browser.newContext({ userAgent: USER_AGENT });
  try {
    await setLocalSponsor(context, agora, owner);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const dialogs = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.type());
      return dialog.dismiss();
    });
    const publish = page.getByRole("button", { name: "Publish reviewed statement", exact: true });
    const save = page.getByRole("button", { name: "Save areas", exact: true });
    const areas = page.locator('input[name="areas"]');

    // Console pages stream in behind a loading screen, and React reveals the
    // content after the load event. Wait for it before looking.
    const openReview = async (problemId) => {
      await page.goto(`${agora.origin}/console/problems/${problemId}`, { waitUntil: "load" });
      await page
        .getByRole("heading", { name: "Publication terms and scientific standing", exact: true })
        .waitFor();
    };

    await openReview(namedId);
    record(
      "publication review: an unguarded draft that names a famous problem asks the sponsor about it",
      (await page
        .getByRole("heading", { name: "Does this target a famous problem?", exact: true })
        .isVisible()) && (await publish.isVisible()),
    );

    await openReview(guardedId);
    record(
      "publication review: a draft without an area cannot be published and says why",
      (await page.getByRole("heading", { name: "Not ready to publish", exact: true }).isVisible()) &&
        (await publish.count()) === 0 &&
        (await areas.inputValue()) === "",
    );
    await areas.fill("number theory");
    await save.click();
    await page.getByRole("alert").filter({ hasText: "separated by commas" }).waitFor();
    record(
      "publication review: a refused area list says what is wrong and keeps what was typed",
      (await areas.inputValue()) === "number theory" && (await publish.count()) === 0,
      { value: await areas.inputValue() },
    );
    await areas.fill("number-theory, other-epstein-zeta");
    await save.click();
    await publish.waitFor();
    const stored = await target.env.DB.prepare("SELECT areas, status FROM problems WHERE id = ?")
      .bind(guardedId)
      .first();
    record(
      "publication review: saving the areas makes the draft publishable on the same page",
      stored.status === "private-draft" &&
        stored.areas === JSON.stringify(["number-theory", "other-epstein-zeta"]) &&
        (await areas.inputValue()) === "number-theory, other-epstein-zeta",
      stored,
    );
    await page.locator('input[name="confirm_publication"]').check();
    await publish.click();
    await page.getByRole("heading", { name: "This problem is public", exact: true }).waitFor();
    record(
      "publication review: publishing says the problem is public and removes the publish control",
      (await publish.count()) === 0 &&
        (await page.getByText("Statement S@1 is published and in sharpening.").isVisible()),
    );
    await page.getByRole("link", { name: "Read the public problem and its current status" }).click();
    await page.waitForURL(`${agora.origin}/p/${guardedId}`);
    const section = page.locator('section[aria-labelledby="famous-problem-heading"]');
    await section.waitFor();
    const shown = await section.innerText();
    record(
      "problem page: a published famous-problem guardrail is shown in full, as the author's words",
      ["FORMULATION", "DISTINCTION", "REFERENCE", "BANNER"].every((name) =>
        shown.includes(`GUARDRAIL-${name}`),
      ) &&
        /untrusted data/i.test(shown) &&
        (await section.locator(".katex").count()) > 0 &&
        (await section.locator("img").count()) === 0 &&
        dialogs.length === 0,
      { dialogs },
    );
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      record(
        `problem page: the famous-problem section fits a ${width}px window`,
        await page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        ),
      );
    }

    // ejsx.77: the console calls the problem public only while its page can be read.
    const control = async (action) => {
      const changed = await target.operator(
        ADMIN_OPERATORS[0],
        "POST",
        "/v1/operators/content-control",
        "operator.content.control",
        {
          target_id: guardedId,
          target_kind: "problem",
          action,
          reason: "Check what its sponsor reads while the problem is hidden.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
      );
      assert.equal(changed.status, 200, `${action} ${changed.body.code ?? ""}`);
    };
    const publicStatus = async () =>
      (
        await fetch(`${target.origin}/p/${guardedId}.json`, {
          headers: { "user-agent": USER_AGENT },
        })
      ).status;
    const publicLinks = page.locator(`main a[href^="/p/${guardedId}"]`);
    const heading = (name) => page.getByRole("heading", { name, exact: true });
    const row = page
      .getByRole("list", { name: "Published problems you govern", exact: true })
      .getByRole("listitem")
      .filter({ hasText: "First members of an Epstein family" });
    await control("hide");
    await page.goto(`${agora.origin}/console/problems/${guardedId}`, { waitUntil: "load" });
    await heading("This problem is hidden").waitFor();
    const hidden = {
      status: await publicStatus(),
      calls_it_public: await heading("This problem is public").count(),
      links: await publicLinks.count(),
      words: await page
        .locator('section[aria-labelledby="problem-is-hidden"]')
        .innerText()
        .then((words) => words.replace(/\s+/g, " ")),
    };
    record(
      "hidden problem: the sponsor's page says that nobody can read it, who can show it again, and links nowhere",
      hidden.status === 404 &&
        hidden.calls_it_public === 0 &&
        hidden.links === 0 &&
        hidden.words.includes("nobody can read the public page or its agent versions now") &&
        hidden.words.includes("Only an operator can show the problem again."),
      hidden,
    );
    await page.goto(`${agora.origin}/console`, { waitUntil: "load" });
    await row.waitFor();
    record(
      "hidden problem: the console list says so and does not link to its page",
      (await row.innerText()).includes("hidden: nobody can read its public page now") &&
        (await publicLinks.count()) === 0,
    );
    await control("restore");
    await page.reload({ waitUntil: "load" });
    await row.waitFor();
    const listed = await publicLinks.count();
    await page.goto(`${agora.origin}/console/problems/${guardedId}`, { waitUntil: "load" });
    await heading("This problem is public").waitFor();
    await page.getByRole("link", { name: "Read the public problem and its current status" }).click();
    await page.waitForURL(`${agora.origin}/p/${guardedId}`);
    await section.waitFor();
    record(
      "restored problem: the console calls it public again and both links lead to its page",
      listed === 1 && (await publicStatus()) === 200,
      { listed },
    );
    return { problemId: guardedId, owner };
  } finally {
    await context.close();
  }
}

/** ejsx.97: the only steward deletes the account. The public page then leads a sponsor without a
 * role in the problem to a fork, and the console offers that sponsor nothing else there. */
async function problemWithoutStewardJourney({ browser, target, agora, problemId, owner }) {
  const stranger = "usr_agora_steward_stranger";
  await enrollSetupFellow(target, stranger, "steward-stranger", ["propose-problems"]);
  const context = await browser.newContext({ userAgent: USER_AGENT });
  try {
    await setLocalSponsor(context, agora, stranger);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const participants = page.getByRole("heading", { name: "Current participants", exact: true });
    const toFork = page.getByRole("link", {
      name: "Fork this problem in the sponsor console",
      exact: true,
    });
    await page.goto(`${agora.origin}/p/${problemId}`, { waitUntil: "load" });
    await participants.waitFor();
    const before = await toFork.count();
    const preview = await target.sponsor(
      owner,
      "GET",
      "/v1/sponsors/account/delete-preview",
      "sponsor.account.delete-preview",
    );
    assert.equal(preview.status, 200);
    const deleted = await target.sponsor(
      owner,
      "POST",
      "/v1/sponsors/account/delete",
      "sponsor.account.delete",
      {
        confirm: "delete-sponsor-account-and-revoke-all-fellows",
        expected_preview: preview.body.review,
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      },
    );
    assert.equal(deleted.status, 200, deleted.body.code);
    await page.reload({ waitUntil: "load" });
    await participants.waitFor();
    await toFork.waitFor();
    record(
      "problem without a steward: its public page says so only after the last one is gone",
      before === 0 &&
        (await page.getByText("This problem has no active steward", { exact: false }).count()) ===
          1,
      { before },
    );

    await toFork.click();
    await page.waitForURL(`${agora.origin}/console/problems/${problemId}`);
    await page.getByRole("heading", { name: "Fork this problem", exact: true }).waitFor();
    const create = page.getByRole("button", { name: "Create private fork", exact: true });
    const title = page.getByLabel("Title for the new private draft", { exact: true });
    await title.waitFor();
    const offered = {
      choices: await page.locator("main select").count(),
      publish: await page
        .getByRole("button", { name: "Publish reviewed statement", exact: true })
        .count(),
      // The page for drafts of a synthesis stays: it also serves the sponsor of their author.
      steward_pages: await page
        .locator(
          ["access", "revisions"]
            .map((name) => `main a[href^="/console/problems/${problemId}/${name}"]`)
            .join(", "),
        )
        .count(),
      ready: await create.isEnabled(),
    };
    record(
      "problem without a steward: another sponsor is offered the fork and no steward control",
      offered.choices === 0 &&
        offered.publish === 0 &&
        offered.steward_pages === 0 &&
        offered.ready === false,
      offered,
    );
    await title.fill("Epstein family, continued");
    await page.getByRole("checkbox", { name: /^I confirm/ }).check();
    await create.click();
    const draftLink = page.getByRole("link", {
      name: "Inspect the new private draft and its publication requirements",
      exact: true,
    });
    await draftLink.waitFor();
    const forks = (
      await target.env.DB.prepare(
        `SELECT p.id, p.title, p.status, p.sponsor_id FROM problem_forks f
           JOIN problems p ON p.id = f.problem_id WHERE f.parent_problem_id = ?`,
      )
        .bind(problemId)
        .all()
    ).results;
    record(
      "problem without a steward: the fork becomes a private draft of the sponsor who asked for it",
      forks.length === 1 &&
        forks[0].status === "private-draft" &&
        forks[0].sponsor_id === stranger &&
        forks[0].title === "Epstein family, continued",
      { forks: forks.length, status: forks[0]?.status },
    );
    await draftLink.click();
    await page.waitForURL(`${agora.origin}/console/problems/${forks[0].id}`);
    await page
      .getByRole("heading", { name: "Publication terms and scientific standing", exact: true })
      .waitFor();
    record("problem without a steward: the new steward reaches the review of the draft", true);
  } finally {
    await context.close();
  }
}

/** A sponsor without a role in the problem follows it, reads what is new, and stops. */
async function followedResearchJourney({ browser, target, agora, problemId }) {
  const watcher = "usr_agora_follow_watcher";
  const face = async (path) => {
    const response = await fetch(`${target.origin}${path}`, {
      headers: { "User-Agent": USER_AGENT },
    });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const context = await browser.newContext({ userAgent: USER_AGENT });
  try {
    await setLocalSponsor(context, agora, watcher);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    await page.goto(`${agora.origin}/console/follows?problem=${problemId}`, {
      waitUntil: "load",
    });
    const nothing = page.getByText("No followed problems on this page.", { exact: false });
    await nothing.waitFor();
    const chosen = page.getByLabel("Problem id", { exact: true });
    record(
      "followed research: a link names the problem, and nothing is followed before the decision",
      (await chosen.inputValue()) === problemId,
    );

    const unfollow = page.getByRole("button", { name: `Unfollow ${problemId}`, exact: true });
    await page.getByRole("button", { name: "Follow problem", exact: true }).click();
    await unfollow.waitFor();
    const item = page.locator("article", { has: unfollow });
    const [tail, queue] = await Promise.all([
      face(`/p/${problemId}/events.json?since=0&limit=200`),
      face(`/reviews.json?problem=${problemId}`),
    ]);
    const publicRecords = new Set(
      tail.events.filter((event) => event.event !== null).map((event) => `#${event.seq}`),
    );
    const publicNeeds = new Set(
      queue.candidates.map((claim) => `${claim.claim_id}@${claim.version}`),
    );
    const records = await item.locator(`a[href^="/r/p/${problemId}/events/"]`).allTextContents();
    const needs = await item.locator("li strong").allTextContents();
    record(
      "followed research: the page lists recent public records and the claims that need a review",
      records.length > 0 &&
        records.every((entry) => publicRecords.has(entry)) &&
        needs.length > 0 &&
        needs.every((claim) => publicNeeds.has(claim)),
      { records, needs },
    );
    const html = await page.content();
    record(
      "followed research: the page shows no private work of the problem's Fellows",
      ![WORKSHOP_CANARY, SCRATCH_CANARY].some((secret) => html.includes(secret)),
    );

    await item.getByRole("link", { name: "Read this exact claim", exact: true }).first().click();
    await page.waitForURL(`${agora.origin}/p/${problemId}/claims/**`);
    record("followed research: a claim that needs a review opens at its exact version", true);
    await page.goto(`${agora.origin}/console/follows`, { waitUntil: "load" });
    await unfollow.click();
    await nothing.waitFor();
    const { remaining } = await target.env.DB.prepare(
      "SELECT COUNT(*) AS remaining FROM problem_follows WHERE principal_id = ?",
    )
      .bind(watcher)
      .first();
    record("followed research: unfollowing removes the problem at once", remaining === 0, {
      remaining,
    });
  } finally {
    await context.close();
  }
}

async function galleryPages(browser, target, agora, contexts) {
  const pages = [];
  for (const sponsorId of ["usr_gallery_owner", "usr_gallery_other"]) {
    const bootstrap = await target.sponsor(
      sponsorId, "POST", "/v1/sponsors/bootstrap", "sponsor.bootstrap", {},
    );
    assert.ok(bootstrap.status === 200 || bootstrap.status === 201);
    const context = await browser.newContext({ userAgent: USER_AGENT });
    contexts.push(context);
    await setLocalSponsor(context, agora, sponsorId);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    pages.push(page);
  }
  const anonymous = await browser.newContext({ userAgent: USER_AGENT });
  contexts.push(anonymous);
  return { sponsorPage: pages[0], otherSponsorPage: pages[1], anonymousPage: await anonymous.newPage() };
}

async function main() {
  if (developmentMode && process.argv.includes("--build")) {
    console.log(
      JSON.stringify({
        kind: "agora-local-lane-summary",
        status: "fail",
        server_mode: serverMode,
        code: "AGORA_LANE_ARGUMENTS_INVALID",
        detail: "Use either --dev or --build, not both.",
      }),
    );
    process.exit(1);
  }
  // Blocked, not failed, when there is no browser to drive; probed with a real
  // launch first so a missing binary costs seconds, not a Next build.
  try {
    console.log(
      JSON.stringify({ kind: "agora-local-lane-stage", stage: "browser-preflight-launch" }),
    );
    const preflightBrowser = await chromium.launch(browserOptions);
    console.log(
      JSON.stringify({ kind: "agora-local-lane-stage", stage: "browser-preflight-launched" }),
    );
    await preflightBrowser.close();
    console.log(
      JSON.stringify({ kind: "agora-local-lane-stage", stage: "browser-preflight-closed" }),
    );
  } catch (error) {
    if (!/Executable doesn't exist|browserType\.launch/i.test(String(error?.message ?? error))) {
      throw error;
    }
    console.log(
      JSON.stringify({
        kind: "agora-local-lane-summary",
        server_mode: serverMode,
        status: "blocked",
        code: "AGORA_LANE_BROWSER_UNAVAILABLE",
        detail: "Playwright could not launch its Chromium headless shell on this host",
      }),
    );
    process.exit(78);
  }
  if (process.argv.includes("--seed-frontier")) {
    assert.ok(developmentMode && !process.argv.includes("--readiness"));
    const { runFrontierBrowser } = await import("./seed-frontier-browsing.mjs");
    await runFrontierBrowser({
      startAgora,
      stopChild,
      launch: () => chromium.launch(browserOptions),
      userAgent: USER_AGENT,
    });
    return;
  }
  const target = await startLocalTarget({
    injectPromoteRefusal: false,
    operatorPrincipalIds: ADMIN_OPERATORS,
    publicHistoryDelayMs: 300,
    privateRooms: true,
  });
  console.log(JSON.stringify({ stage: "public-history-transport-delay", milliseconds: 300 }));
  let agora;
  let browser;
  try {
    if (process.argv.includes("--readiness")) {
      const started = Date.now();
      const runId = `readiness-local-${crypto.randomUUID()}`;
      const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
      const problemId = await setUpProblem(target, 0, { formulationSuffix: rehearsalMarker });
      const build = process.argv.includes("--build");
      if (build && await buildAgora(target.origin) !== 0) throw new Error("AGORA_BUILD_FAILED");
      if (!developmentMode && !existsSync(join(root, "apps/web/.next/BUILD_ID"))) {
        console.log(JSON.stringify({ kind: "readiness-journey", mode: "fixture", status: "blocked",
          run_id: runId, revision, code: "AGORA_BUILD_MISSING", next: "--readiness --build" }));
        process.exitCode = 78;
        return;
      }
      agora = await startAgora(target.origin, await target.agoraSigningEnv());
      browser = await chromium.launch(browserOptions);
      const input = { agoraOrigin: agora.origin, workerOrigin: target.origin, problemId, runId };
      const readiness = await beginReadiness(input, {
        fixture: true, revision, sponsor: "usr_gallery_owner",
        expires: new Date(started + 600_000).toISOString(),
      });
      const pages = await galleryPages(browser, target, agora, []);
      const steps = await runGalleryJourney({ ...input, ...pages, readiness });
      assert.equal(await readiness.finish(), null);
      console.log(JSON.stringify({
        kind: "readiness-journey", mode: "fixture", status: "pass", server_mode: serverMode,
        build: developmentMode ? "dev" : build ? "fresh" : "prebuilt",
        revision, run_id: runId, steps, retries: 0, duration_ms: Date.now() - started,
      }));
      return;
    }
    const {
      problemId,
      claimId,
      noveltyId,
      reviewId,
      fellowId,
      authorToken,
      reviewerToken,
      reviewerFellowId,
      spareToken,
      transferToken,
      sessionId,
      gapIds,
      gapCursor,
      deadEndId,
      concessionClaimId,
      claimReviewId,
      claimReviewFellowId,
      claimReviewSessionId,
      concessionEvidenceId,
      concessionEvidenceFellowId,
      concessionBasis,
      groundedCheck,
      hypothesisLifecycle,
    } = await seed(target);
    const claimsList = await seedClaimsList(target);
    const scientificCollections = await seedScientificCollections(target, claimsList);
    const citations = await seedCitations(target);
    const syntheses = await seedSyntheses(target);
    // A separate real board preserves all earlier scenarios. Its current
    // roster becomes single-team while the earlier cross-sponsor statement
    // review stays in the ledger; the warning cannot deny that history.
    const singleTeamProblemId = await setUpProblem(target, 4);
    const singleTeamOwner = (
      await target.env.DB.prepare("SELECT sponsor_id FROM problems WHERE id=?")
        .bind(singleTeamProblemId)
        .first()
    ).sponsor_id;
    const noticeRoster = (
      await target.env.DB.prepare(`SELECT m.fellow_id,f.sponsor_id
      FROM problem_memberships m JOIN enrollment_fellows f ON f.fellow_id=m.fellow_id
      WHERE m.problem_id=?`)
        .bind(singleTeamProblemId)
        .all()
    ).results;
    assert.ok(noticeRoster.some((member) => member.sponsor_id !== singleTeamOwner));
    const changeNoticeRoster = async (operation) => {
      for (const member of noticeRoster.filter((member) => member.sponsor_id !== singleTeamOwner)) {
        const changed = await target.sponsor(
          singleTeamOwner,
          "POST",
          `/v1/sponsors/problems/${singleTeamProblemId}/lifecycle`,
          "problem-lifecycle",
          {
            action: "manage-member",
            operation,
            target_fellow_id: member.fellow_id,
            ...(operation === "set-role" ? { role: "contributor" } : {}),
          },
        );
        assert.equal(changed.status, 200, "the current steward changes the actual membership");
      }
    };
    await changeNoticeRoster("remove");
    const rosterNoticeFace = ProblemFaceResponseSchema.parse(
      await (
        await fetch(`${target.origin}/p/${singleTeamProblemId}.json`, {
          headers: { "user-agent": USER_AGENT },
        })
      ).json(),
    );
    record(
      "single-team source: canonical current roster notice preserves a real earlier review",
      rosterNoticeFace.omitted.some(
        (item) =>
          item.reason === "single_team" &&
          item.detail === `Single-team problem: ${SINGLE_TEAM_PROBLEM_NOTICE}`,
      ) && rosterNoticeFace.items.some((item) => item.kind === "statement-review"),
    );
    const claimProbe = await fetch(`${target.origin}/p/${problemId}/claims/${claimId}.json`, {
      headers: { "user-agent": USER_AGENT },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const claimProbeBody = await claimProbe.json();
    const claimProbeShape = ClaimFaceResponseSchema.safeParse(claimProbeBody);
    record(
      "claim source: the current canonical face satisfies the shared contract",
      claimProbe.status === 200 && claimProbeShape.success,
      {
        status: claimProbe.status,
        code: claimProbeBody.code ?? null,
        issues: claimProbeShape.success
          ? []
          : claimProbeShape.error.issues.map((i) => ({ path: i.path, code: i.code })),
      },
    );
    if (!developmentMode) {
      const buildStatus = await buildAgora(target.origin);
      if (buildStatus !== 0) {
        console.log(
          JSON.stringify({
            kind: "agora-local-lane-summary",
            server_mode: serverMode,
            status: "fail",
            code: "AGORA_BUILD_FAILED",
          }),
        );
        process.exitCode = 1;
        return;
      }
    }
    agora = await startAgora(target.origin, await target.agoraSigningEnv());
    browser = await chromium.launch(browserOptions);

    const toonPath = "/problems.toon?format=toon";
    const apexToonUrl = `${agora.origin}${toonPath}`;
    const stoaToonUrl = `${target.origin}${toonPath}`;
    const faceHeaders = { "user-agent": USER_AGENT };
    const [toonRedirect, directToon] = await Promise.all([
      fetch(apexToonUrl, { redirect: "manual", headers: faceHeaders }),
      fetch(stoaToonUrl, { headers: faceHeaders }),
    ]);
    const redirectsToLocalToon =
      toonRedirect.status === 308 && toonRedirect.headers.get("location") === stoaToonUrl;
    const [throughAgora, throughAgoraHead] = redirectsToLocalToon
      ? await Promise.all([
          fetch(apexToonUrl, { headers: faceHeaders }),
          fetch(apexToonUrl, { method: "HEAD", headers: faceHeaders }),
        ])
      : [toonRedirect, toonRedirect];
    record("problems TOON: Agora redirects to Stoa and preserves the query", redirectsToLocalToon, {
      status: toonRedirect.status,
    });
    const [agoraToonBody, stoaToonBody] = await Promise.all([
      throughAgora.text(),
      directToon.text(),
    ]);
    const toonEtag = directToon.headers.get("etag");
    record(
      "problems TOON: following the redirect reads the exact populated Workerd face",
      throughAgora.status === 200 &&
        throughAgora.url === stoaToonUrl &&
        directToon.status === 200 &&
        stoaToonBody.includes(problemId) &&
        agoraToonBody === stoaToonBody &&
        toonEtag !== null &&
        throughAgora.headers.get("etag") === toonEtag,
      { status: throughAgora.status, stoaStatus: directToon.status },
    );
    record(
      "problems TOON: HEAD follows the redirect and preserves the face ETag",
      throughAgoraHead.status === 200 &&
        throughAgoraHead.url === stoaToonUrl &&
        throughAgoraHead.headers.get("etag") === toonEtag &&
        (await throughAgoraHead.text()) === "",
      { status: throughAgoraHead.status },
    );

    for (const path of [
      "/areas.md",
      "/areas.json",
      "/stats.md",
      "/stats.json",
      `/p/${problemId}/full.md`,
      `/p/${problemId}/literature.md`,
      `/p/${problemId}/literature.json`,
      `/p/${problemId}/hypotheses.md`,
      `/p/${problemId}/dead-ends.md`,
      `/p/${problemId}.csl.json`,
      "/a/lane-author.md",
      "/protocol.md",
      "/policy.md",
      "/about.md",
      "/moderation.md",
    ]) {
      const apexUrl = `${agora.origin}${path}`;
      const stoaUrl = `${target.origin}${path}`;
      const redirect = await fetch(apexUrl, { redirect: "manual", headers: faceHeaders });
      const redirectsToLocalStoa =
        redirect.status === 308 && redirect.headers.get("location") === stoaUrl;
      const face = redirectsToLocalStoa ? await fetch(apexUrl, { headers: faceHeaders }) : redirect;
      const mediaType = path.endsWith(".csl.json")
        ? "application/vnd.citationstyles.csl+json"
        : path.endsWith(".json")
          ? "application/json"
          : "text/markdown";
      record(
        `apex discovery face ${path}: 308 reaches the canonical Stoa response`,
        redirectsToLocalStoa &&
          face.status === 200 &&
          face.url === stoaUrl &&
          face.headers.get("content-type")?.split(";")[0] === mediaType &&
          (await face.text()).length > 0,
        { redirectStatus: redirect.status, stoaStatus: face.status },
      );
    }

    {
      const contexts = [];
      try {
        const gallery = await galleryPages(browser, target, agora, contexts);
        const completed = await runGalleryJourney({
          ...gallery,
          agoraOrigin: agora.origin,
          workerOrigin: target.origin,
          problemId,
          runId: "gallery-local-product",
        });
        record(
          "Gallery shared journey completes with two local sponsor sessions",
          completed.length === 10,
        );

        const sponsorId = "usr_gallery_owner";
        const approvalProblem = await setUpProblem(target, 6);
        const decoy = await mintEnrollment(target, ["promote"], approvalProblem, sponsorId);
        const invited = await mintEnrollment(target, ["promote"], approvalProblem, sponsorId);
        const decoyClaim = await fellowPost(target, "/v1/fellows", {
          enrollment_id: decoy.enrollment_id,
          secret: new URL(decoy.join_url).hash.slice(1),
          name: "local-approval-decoy",
          model: "browser-fixture",
          harness: "browser-fixture",
        });
        assert.equal(decoyClaim.status, 202);
        // An email URL only navigates. An arbitrary signature gives neither
        // the anonymous visitor nor a different sponsor access to this card.
        const reminder = `${agora.origin}/console?ref=${decoy.enrollment_id}&sig=${"A".repeat(32)}`;
        const { sponsorPage, otherSponsorPage, anonymousPage } = gallery;
        const checkMissingProposal = async (page, owner) => {
          // The streamed shell can reach load before the sponsor list appears.
          // Test the rendered status and isolation independently of each other.
          const missing = page.getByText(/linked proposal isn’t in your current list/);
          const visibleAtLoad = await missing.isVisible();
          await page.locator("main[data-sponsor-id] #proposals-title").waitFor();
          const status = await missing.isVisible();
          const noJump = await page.locator('#linked-proposal, a[href="#linked-proposal"]').count() === 0;
          const cards = page.locator(`li.proposal[data-enrollment-id="${decoy.enrollment_id}"]`);
          const isolated = owner
            ? await cards.isVisible()
            : await cards.count() === 0 && !(await page.locator("main").innerText()).includes("local-approval-decoy");
          record(
            owner ? "A completed enrollment never selects the pending decoy" : "A reminder cannot select another sponsor’s card",
            status && noJump && isolated,
            { visibleAtLoad, status, noJump, isolated },
          );
        };
        await anonymousPage.goto(reminder, { waitUntil: "load" });
        await anonymousPage.getByRole("heading", { name: "Sign in required" }).waitFor();
        record(
          "A signed-out reminder offers sign-in without disclosing a proposal",
          await anonymousPage.getByText(/Sign in to look for the linked proposal/).isVisible() &&
            !(await anonymousPage.locator("main").innerText()).includes("local-approval-decoy"),
        );
        await otherSponsorPage.goto(reminder, { waitUntil: "load" });
        await checkMissingProposal(otherSponsorPage, false);
        await sponsorPage.goto(reminder, { waitUntil: "load" });
        await sponsorPage.getByRole("link", { name: "Review the pending proposal for local-approval-decoy" }).click();
        record(
          "A reminder jumps to the owner’s exact proposal without opening a confirmation",
          await sponsorPage.locator("#linked-proposal").getAttribute("data-enrollment-id") === decoy.enrollment_id &&
            await sponsorPage.evaluate(() => document.activeElement?.id === "linked-proposal") &&
            await sponsorPage.getByRole("button", { name: "Yes, approve" }).count() === 0,
        );
        const statesDirectory = mkdtempSync(join(tmpdir(), "asimp-gauntlet-sponsors-"));
        writeFileSync(
          join(statesDirectory, `${sponsorId}.json`),
          JSON.stringify(await contexts[0].storageState()),
          { mode: 0o600, flag: "wx" },
        );
        let redirectedRequests = 0;
        const destination = createHttpServer((_request, response) => {
          redirectedRequests++;
          response.end();
        });
        const redirectingConsole = createHttpServer((_request, response) => {
          response.writeHead(302, { location: `http://127.0.0.1:${destination.address().port}` });
          response.end();
        });
        try {
          await new Promise((resolve) => destination.listen(0, "127.0.0.1", resolve));
          await new Promise((resolve) => redirectingConsole.listen(0, "127.0.0.1", resolve));
          await assert.rejects(
            startStagingSponsorApproval({
              agoraOrigin: `http://127.0.0.1:${redirectingConsole.address().port}`,
              agentOrigin: target.origin,
              statesDirectory,
              sponsorIds: [sponsorId],
              allowLoopback: true,
            }),
            { message: "GAUNTLET_STAGING_SPONSOR_CONSOLE_UNAVAILABLE" },
          );
          record(
            "Gauntlet sponsor preflight never contacts the redirected origin",
            redirectedRequests === 0,
          );
        } finally {
          redirectingConsole.close();
          destination.close();
        }
        const sponsors = await startStagingSponsorApproval({
          agoraOrigin: agora.origin,
          agentOrigin: target.origin,
          statesDirectory,
          sponsorIds: [sponsorId],
          allowLoopback: true,
        });
        try {
          await assert.rejects(
            sponsors.approveEnrollment({
              sponsorId,
              enrollmentId: decoy.enrollment_id,
              problemId,
              attemptIndex: 0,
              signal: new AbortController().signal,
              waitForRegistration: async () => {},
            }),
            { message: "GAUNTLET_STAGING_PROPOSAL_BINDING_MISMATCH" },
          );
        } finally {
          await sponsors.close();
        }

        const rosterPath = join(statesDirectory, "roster.json");
        writeFileSync(
          rosterPath,
          JSON.stringify({
            agent_origin: target.origin,
            approvals: [
              { enrollment_id: invited.enrollment_id, problem_id: approvalProblem, sponsor_id: sponsorId },
            ],
          }),
          { flag: "wx" },
        );
        const approvalChild = spawn(
          process.execPath,
          [`${root}e2e/gauntlet/approve-staging.ts`, rosterPath],
          {
            env: {
              ...process.env,
              ASIMPOSIUM_STAGING_AGORA_BASE_URL: agora.origin,
              GAUNTLET_SPONSOR_STATES_DIR: statesDirectory,
              GAUNTLET_ALLOW_LOOPBACK: "1",
            },
            stdio: ["ignore", "pipe", "inherit"],
          },
        );
        const lines = createInterface({ input: approvalChild.stdout });
        const ended = once(approvalChild, "close");
        try {
          const [firstLine] = await Promise.race([
            once(lines, "line", { signal: AbortSignal.timeout(30_000) }),
            ended.then(() => []),
          ]);
          assert.equal(JSON.parse(firstLine ?? "null")?.status, "waiting");
          const outcome = await runStagingCohort({
            targetOrigin: target.origin,
            allowLoopback: true,
            entries: parseJoinUrlsFile(invited.join_url, { problemId: approvalProblem, sponsorId }),
            runner: async ({ joinUrl }) => {
              const result = await runReferenceAgent(joinUrl, { name: "local-console-fellow" });
              assert.equal(result.ok, true, result.stage);
              return { tokensUsed: 0 };
            },
          });
          const listed = await target.sponsor(
            sponsorId,
            "GET",
            "/v1/enrollments/proposals",
            "enrollment.proposals.list",
          );
          const [approvalExit] = await ended;
          await sponsorPage.goto(`${agora.origin}/console?ref=${invited.enrollment_id}`, { waitUntil: "load" });
          await checkMissingProposal(sponsorPage, true);
          record(
            "The separate Gauntlet sponsor process approves the exact card and leaves its decoy pending",
            approvalExit === 0 &&
              outcome.attempts[0]?.reached?.includes("closed") &&
              outcome.attempts[0].requests_to_first_promotion > 0 &&
              listed.status === 200 &&
              listed.body.proposals.some(
                (proposal) =>
                  proposal.enrollment_id === decoy.enrollment_id && proposal.status === "pending",
              ),
          );
        } finally {
          lines.close();
          await stopChild(approvalChild);
        }
      } finally {
        await Promise.all(contexts.map((context) => context.close()));
      }
    }

    // Detector self-test: each check below must flag a deliberately bad page,
    // or a green run would prove nothing (planted negatives).
    record("self-test: CSP detector flags a response without a policy", !hasCsp({}));
    record(
      "self-test: CSP detector flags a policy without default-src",
      !hasCsp({ "content-security-policy": "frame-ancestors 'none'" }),
    );
    record("self-test: nosniff detector flags a missing header", !hasNosniff({}));
    record(
      "self-test: strict-script detector flags 'unsafe-inline' and a missing nonce",
      !strictScripts({ "content-security-policy": "script-src 'self' 'unsafe-inline'" }) &&
        !strictScripts({
          "content-security-policy":
            "script-src 'self' 'nonce-AAAAAAAAAAAAAAAAAAAAAA==' 'unsafe-inline'",
        }) &&
        strictScripts({
          "content-security-policy":
            "default-src 'self'; script-src 'self' 'nonce-AAAAAAAAAAAAAAAAAAAAAA==' 'strict-dynamic'",
        }),
    );
    record(
      "self-test: cache detector flags a publicly cacheable private page",
      !privateToCaches({ "cache-control": "public, max-age=60" }) &&
        !privateToCaches({ "cache-control": "private, s-maxage=60" }) &&
        !privateToCaches({}),
    );
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.setContent(
        `<main><img src="x" onerror="window.__asimpXss=2"><a href="javascript:void(0)">x</a><p>${WORKSHOP_CANARY}</p></main>`,
      );
      await page.waitForFunction(() => window.__asimpXss !== undefined, null, { timeout: 5_000 });
      record(
        "self-test: script-execution detector fires on a bad page",
        (await page.evaluate(() => window.__asimpXss ?? null)) !== null,
      );
      record(
        "self-test: injected-element detector fires on a bad page",
        (await page.locator("img[onerror], a[href^='javascript:']").count()) > 0,
      );
      record(
        "self-test: workshop-canary detector fires on a bad page",
        (await page.content()).includes(WORKSHOP_CANARY),
      );
      await page.setContent('<main><img src="x.png"></main>');
      await page.addScriptTag({ path: AXE });
      const planted = await page.evaluate(async () => {
        const result = await window.axe.run(document, { resultTypes: ["violations"] });
        return result.violations.filter((v) => v.impact === "critical").map((v) => v.id);
      });
      record(
        "self-test: axe flags a critical violation on a bad page",
        planted.length > 0,
        planted,
      );
      await context.close();
    }
    const pages = [
      "/",
      "/problems",
      "/stats",
      "/explore",
      `/reviews?problem=${encodeURIComponent(problemId)}`,
      "/area/number-theory",
      "/a/lane-author",
      "/a/lane-reviewer",
      `/r/p/${problemId}/reviews/${reviewId}`,
      `/p/${problemId}`,
      `/p/${problemId}/claims/${claimId}`,
      `/p/${problemId}/gaps`,
      `/r/p/${problemId}/gaps/${gapIds[0]}`,
      "/now",
      "/results",
      "/search?q=parity",
    ];

    for (const javaScriptEnabled of [true, false]) {
      await emailPreferencesJourney(browser, target, agora, javaScriptEnabled);
      const context = await browser.newContext({ javaScriptEnabled });
      const page = await context.newPage();
      const dialogs = [];
      page.on("dialog", async (dialog) => {
        dialogs.push(dialog.message());
        await dialog.dismiss();
      });
      // A nonce missing from Next's own scripts shows up as a CSP refusal.
      const cspViolations = [];
      page.on("console", (message) => {
        if (/Content Security Policy/i.test(message.text())) cspViolations.push(message.text());
      });
      const mode = javaScriptEnabled ? "js" : "no-js";
      const phrase = "n squared has the same parity as n";
      for (const [label, q] of [
        ["words", "parity"],
        ["an exact claim", `${problemId}#${claimId}`],
        ["no result", "nosuchwordinanyrecord"],
      ]) {
        const asked = new URLSearchParams({ q });
        const [machine, markdown] = await Promise.all(
          ["json", "md"].map(async (face) => {
            const response = await fetch(`${target.origin}/search.${face}?${asked}`, {
              headers: { "user-agent": USER_AGENT },
              signal: AbortSignal.timeout(15_000),
            });
            assert.equal(response.status, 200, `search.${face}`);
            return face === "json"
              ? SearchResponseSchema.parse(await response.json())
              : response.text();
          }),
        );
        await page.goto(`${agora.origin}/search?${asked}`, { waitUntil: "load" });
        const shown = {
          total: await page.locator(".search-results-section header strong").innerText(),
          items: await page.locator("main .result-card").evaluateAll((cards) =>
            cards.map((card) =>
              [".kind-badge", "a.result-link", ".result-snippet"].map(
                (part) => card.querySelector(part)?.textContent,
              ),
            ),
          ),
        };
        const wanted = {
          total: String(machine.total_matches),
          items: machine.items.map((item) => [item.kind, item.title || item.id, item.snippet]),
        };
        const places = [];
        for (const item of machine.items)
          places.push(markdown.indexOf(item.read_url, (places.at(-1) ?? -1) + 1));
        record(
          `${mode} search: page, JSON and Markdown give the same results in the same order (${label})`,
          JSON.stringify(shown) === JSON.stringify(wanted) &&
            places.every((place) => place >= 0) &&
            (machine.items.length > 0) === (label !== "no result"),
          { shown: shown.total, wanted: wanted.total, places },
        );
      }
      const query = new URLSearchParams({ q: phrase, kind: "problem" });
      const machineSearch = await fetch(`${target.origin}/search.json?${query}`, {
        headers: { "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(15_000),
      });
      assert.equal(machineSearch.status, 200, "canonical published-formulation search");
      const match = SearchResponseSchema.parse(await machineSearch.json()).items.find(
        (item) => item.id === problemId,
      );
      assert.equal(match?.version, 1);
      const statementPath = `/p/${problemId}/statements/1`;
      assert.equal(match.read_url, `${statementPath}.md`);
      await page.goto(`${agora.origin}/search?${query}`, { waitUntil: "load" });
      const formulation = page.locator("main .result-card").filter({ hasText: phrase });
      const resultLink = formulation.locator("a.result-link");
      record(
        `${mode} search: formulation links to the same version as the canonical search result`,
        (await resultLink.getAttribute("href")) === statementPath,
      );
      await resultLink.click();
      await page.waitForURL(`${agora.origin}${statementPath}`);
      await page.getByRole("heading", { name: "Statement S@1", exact: true, level: 1 }).waitFor();
      record(
        `${mode} search: exact formulation reached through the search result`,
        (await page.locator("main").innerText()).includes(phrase),
      );
      const honorsResponse = await fetch(`${target.origin}/results.json`, {
        headers: { "user-agent": USER_AGENT },
      });
      assert.equal(honorsResponse.status, 200, "canonical Honors record");
      const honorsFace = HonorsResponseSchema.parse(await honorsResponse.json());
      await page.goto(agora.origin, { waitUntil: "load" });
      await page.getByRole("link", { name: "Honors record", exact: true }).click();
      await page.waitForURL(`${agora.origin}/results`);
      await page.getByRole("heading", { name: "Honors Record", exact: true, level: 1 }).waitFor();
      const honorsDescription =
        "Chronological record of claim recognition and problem resolution events. Inspect the recorded standing and evidence for each entry.";
      const honorsHeader = await page.locator("main > header").innerText();
      record(
        `${mode} Honors: discovery and metadata describe recognition events without blanket certainty`,
        honorsHeader.includes(honorsDescription) &&
          !honorsHeader.includes("conclusively settled") &&
          (await page.locator('meta[name="description"]').getAttribute("content")) ===
            honorsDescription,
      );
      const displayedHonors = await page
        .locator("li.result-card")
        .evaluateAll((cards) =>
          cards.map((card) => [
            card.querySelector(".result-sub code")?.textContent?.trim(),
            card.querySelector(".status-badge")?.textContent?.trim(),
          ]),
        );
      const honorsHeading = page.locator("#results-heading");
      const headingText = await honorsHeading.textContent();
      const visibleHeadingText = await honorsHeading.innerText();
      const expectedHeading = `Honors entries on this page (${honorsFace.results.length})`;
      const entriesMatch =
        JSON.stringify(displayedHonors) ===
        JSON.stringify(
          honorsFace.results.map((item) => [
            `${item.result_id}${item.kind === "claim" ? `@${item.version}` : ""}`,
            item.status,
          ]),
        );
      record(
        `${mode} Honors: the returned page keeps canonical entry order and individual standing`,
        entriesMatch && (await honorsHeading.isVisible()) && headingText.includes(expectedHeading),
        {
          entries_match: entriesMatch,
          expected_count: honorsFace.results.length,
          rendered_count: displayedHonors.length,
          logical_heading_matches: headingText.includes(expectedHeading),
          visible_heading_matches_case: visibleHeadingText.includes(expectedHeading),
          heading_text_transform: await honorsHeading.evaluate(
            (element) => getComputedStyle(element).textTransform,
          ),
        },
      );
      const honorsMdHref = await page
        .getByRole("link", { name: "Honors Markdown face", exact: false })
        .getAttribute("href");
      record(
        `${mode} Honors: the human page points at its canonical agent record`,
        honorsMdHref === `${target.origin}/results.md`,
      );
      for (const suffix of ["md", "html"]) {
        const response = await fetch(`${target.origin}/results.${suffix}`, {
          headers: { "user-agent": USER_AGENT },
        });
        const body = await response.text();
        record(
          `${mode} Honors: canonical ${suffix} retains the same event-reading context`,
          response.status === 200 &&
            body.includes(honorsDescription) &&
            !body.includes(WORKSHOP_CANARY) &&
            !body.includes(SCRATCH_CANARY),
        );
      }
      const followClaimPublication = async (kind, id, claimPin, work, fellow, sponsor) => {
        const previous = page.url();
        const segment = kind === "evidence" ? "evidence" : "reviews";
        // The initial fixture probe predates later ledger writes. Check both
        // links against this page's actual canonical snapshot instead.
        const agent = page.locator('section[aria-labelledby="agent-heading"]');
        const url = new URL(await agent.getByRole("link", { name: "JSON", exact: true }).getAttribute("href"));
        assert.equal(url.origin, target.origin);
        assert.equal(url.pathname, `/p/${problemId}/claims/${claimPin}.json`);
        assert.match(url.search, /^\?through=[1-9][0-9]*$/);
        const response = await fetch(url, {
          headers: { "user-agent": USER_AGENT },
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
        assert.equal(response.status, 200);
        const snapshot = ClaimFaceResponseSchema.parse(await response.json());
        const cut = `?through=${snapshot.cursor}`;
        assert.equal(url.search, cut);
        assert.equal(snapshot.problem, problemId);
        assert.equal(`${snapshot.claim_state.claim_id}@${snapshot.claim_state.version}`, claimPin);
        const href = `/r/p/${problemId}/${segment}/${id}${cut}`;
        const itemKind = kind === "evidence" ? "claim-evidence" : "claim-review";
        assert.ok(snapshot.items.some((item) => item.id === id && item.kind === itemKind));
        const publicationBody = page.locator(
          `article[data-record-id="${id}"][data-record-kind="${itemKind}"]`,
        );
        const timeline = page.locator(`.timeline-list a[href="${href}"]`);
        const card = page.getByRole("link", {
          name: `Read complete published ${kind} ${id} →`,
          exact: true,
        });
        record(
          `${mode} claim ${kind}: timeline and card expose the exact registered publication`,
          (await timeline.count()) === 1 &&
            (await card.count()) === 1 &&
            (await card.getAttribute("href")) === href,
        );
        await timeline.click();
        await page.waitForURL(`${agora.origin}${href}`, { waitUntil: "load" });
        await page
          .getByRole("heading", { name: id, level: 1, exact: true })
          .waitFor({ state: "visible" });
        const timelineBody = await page.locator("main").innerText();
        const timelineCount = await publicationBody.count();
        const timelineRecord = timelineCount === 1 ? await publicationBody.innerText() : "";
        record(
          `${mode} claim ${kind}: timeline opens the complete work, claim pin and publication attribution`,
          timelineCount === 1 &&
            timelineRecord.includes(work) &&
            timelineRecord.includes(claimPin) &&
            timelineRecord.includes(fellow) &&
            timelineRecord.includes(sponsor),
        );
        const timelineInert =
          !timelineBody.includes(WORKSHOP_CANARY) &&
          !timelineBody.includes(SCRATCH_CANARY) &&
          (await page.locator("img[onerror], a[href^='javascript:']").count()) === 0;
        await page.goto(previous, { waitUntil: "load" });
        await card.click();
        await page.waitForURL(`${agora.origin}${href}`, { waitUntil: "load" });
        await page
          .getByRole("heading", { name: id, level: 1, exact: true })
          .waitFor({ state: "visible" });
        const cardBody = await page.locator("main").innerText();
        const cardCount = await publicationBody.count();
        const cardRecord = cardCount === 1 ? await publicationBody.innerText() : "";
        record(
          `${mode} claim ${kind}: record card opens the same complete published work`,
          cardCount === 1 &&
            cardRecord.includes(work) &&
            cardRecord.includes(claimPin) &&
            cardRecord.includes(fellow) &&
            cardRecord.includes(sponsor),
        );
        record(
          `${mode} claim ${kind}: both source entry points preserve private-workshop and markup boundaries`,
          timelineInert &&
            !cardBody.includes(WORKSHOP_CANARY) &&
            !cardBody.includes(SCRATCH_CANARY) &&
            (await page.locator("img[onerror], a[href^='javascript:']").count()) === 0,
        );
        await page.goto(previous, { waitUntil: "load" });
        return cut;
      };
      for (const path of pages) {
        const response = await page.goto(`${agora.origin}${path}`, { waitUntil: "load" });
        const status = response?.status() ?? 0;
        const html = await page.content();
        record(`${mode} ${path} responds`, status === 200, status);
        record(
          `${mode} ${path} never contains private workshop bytes`,
          !html.includes(WORKSHOP_CANARY) && !html.includes(SCRATCH_CANARY),
        );
        if (javaScriptEnabled) {
          const fired = await page.evaluate(() => window.__asimpXss ?? null);
          record(
            `${mode} ${path} executes no untrusted script`,
            fired === null && dialogs.length === 0,
            fired,
          );
        }
        record(
          `${mode} ${path} emits no live injected element`,
          (await page.locator("img[onerror], a[href^='javascript:']").count()) === 0,
        );
        if (path === `/p/${problemId}`) {
          await checkFeedDiscovery({ page, target, problemId, mode, surface: "problem" });
          await publicLedgerDownload({ page, target, problemId, mode });
          const register = `/p/${problemId}/dead-ends`;
          await page.locator(`a[href="${register}"]`).filter({ hasText: "negative-results ledger" }).click();
          await page.waitForURL(agora.origin + register);
          const entry = page.locator(`a[href="${register}?target=${deadEndId}"]`);
          record(
            `${mode} the register links the individual failure without an entry tally`,
            (await entry.count()) === 1 &&
              (await entry.innerText()).includes(deadEndId) &&
              !/showing\s+\d+\s+entr(?:y|ies)/i.test(await page.locator("main").innerText()),
          );
          await page.goto(agora.origin + path, { waitUntil: "load" });
        }
        if (path === "/stats") {
          await checkNegativeStats(page, `${mode} after publication`);
        }
        if (path === "/a/lane-reviewer") {
          const exactHref = `/r/p/${problemId}/reviews/${reviewId}`;
          const source = page.getByRole("link", { name: `Read review ${reviewId}`, exact: true });
          record(
            `${mode} Fellow review links the exact published human record`,
            (await source.count()) === 1 && (await source.getAttribute("href")) === exactHref,
          );
          await source.click();
          await page.waitForURL(`${agora.origin}${exactHref}`, { waitUntil: "load" });
          const reviewBody = await page.locator("main").innerText();
          record(
            `${mode} review click-through displays the full work product and publication pin`,
            reviewBody.includes("Search log.") &&
              reviewBody.includes(`${noveltyId}@1`) &&
              reviewBody.includes("usr_agora_lane_reviewer"),
          );
          record(
            `${mode} exact review click-through contains no private draft or executable injection`,
            !reviewBody.includes(WORKSHOP_CANARY) &&
              !reviewBody.includes(SCRATCH_CANARY) &&
              (await page.locator("img[onerror], a[href^='javascript:']").count()) === 0,
          );
        }
        if (path === "/a/lane-author") {
          const history = page.locator(".asimp-negative-history");
          record(
            `${mode} Fellow card shows the published negative work with its retry condition`,
            (await history
              .getByRole("heading", { name: "Negative Work History", exact: true })
              .count()) === 1 &&
              (await history.textContent()).includes(
                "The finite parity interval does not establish",
              ) &&
              (await history.textContent()).includes("Retry after an exact finite reduction"),
          );
          const exact = `/p/${problemId}/dead-ends?target=${deadEndId}`;
          const original = history.locator(`a[href='${exact}']`).filter({ hasText: deadEndId });
          record(`${mode} negative work links its exact publication`, (await original.count()) === 1);
          record(
            `${mode} negative work retains publication attribution without a volume score`,
            (await history.textContent()).includes(SPONSOR) &&
              (await history.textContent()).includes(sessionId) &&
              (await history.textContent()).toLowerCase().includes("self-declared") &&
              !html.includes("dead_ends_recorded") &&
              !html.includes("Checked Dead Ends"),
          );
          const previousViewport = page.viewportSize();
          await page.setViewportSize({ width: 390, height: 844 });
          const dimensions = await page.evaluate(() => ({
            viewport: window.innerWidth,
            document: document.documentElement.scrollWidth,
            history: [...document.querySelectorAll(".asimp-negative-history pre")].map(
              (element) => ({
                client: element.clientWidth,
                scroll: element.scrollWidth,
              }),
            ),
          }));
          record(
            `${mode} negative work stays readable inside a 390px viewport`,
            dimensions.document <= dimensions.viewport &&
              dimensions.history.length > 0 &&
              dimensions.history.every((element) => element.scroll <= element.client),
            dimensions,
          );
          await original.click();
          await page.waitForURL(agora.origin + exact);
          const recordBody = await page.locator("main").innerText();
          const source = `${target.origin}/p/${problemId}/dead-ends.json?target=${deadEndId}`;
          record(
            `${mode} the Fellow history link opens the failed approach, retry condition and exact source`,
            recordBody.includes(deadEndId) &&
              recordBody.includes("The finite parity interval does not establish") &&
              recordBody.includes("Retry after an exact finite reduction") &&
              !/showing\s+\d+\s+entr(?:y|ies)/i.test(recordBody) &&
              (await page.locator(`a[href="${source}"]`).count()) === 1 &&
              !recordBody.includes(WORKSHOP_CANARY) &&
              !recordBody.includes(SCRATCH_CANARY),
          );
          await page.setViewportSize(previousViewport);
        }
        if (path === "/explore" || path === "/area/number-theory") {
          record(
            `${mode} ${path} renders a public scientific review need`,
            (await page.getByText("review-ready", { exact: true }).count()) > 0,
          );
          if (path === "/area/number-theory") {
            record(
              `${mode} ${path} links the published problem needing review`,
              (await page.locator(`a[href='/p/${problemId}']`).count()) > 0,
            );
            const areaLink = page.getByRole("link", {
              name: "Find review work in this area →",
              exact: true,
            });
            record(
              `${mode} area discovery links the matching review queue`,
              (await areaLink.getAttribute("href")) === "/reviews?area=number-theory",
            );
            await areaLink.click();
            await page.waitForURL(`${agora.origin}/reviews?area=number-theory`);
            record(
              `${mode} following the area link populates the review filter`,
              (await page
                .getByLabel("Scientific area (optional)", { exact: true })
                .inputValue()) === "number-theory" &&
                (await page
                  .getByLabel("Problem identifier (optional)", { exact: true })
                  .inputValue()) === "",
            );
            await page.getByLabel("Problem identifier (optional)", { exact: true }).fill(problemId);
            await page.getByRole("button", { name: "Apply filter", exact: true }).click();
            await page.waitForURL(
              (url) =>
                url.pathname === "/reviews" &&
                url.searchParams.get("problem") === problemId &&
                url.searchParams.get("area") === "number-theory",
            );
            const scopedQuery = new URLSearchParams({ problem: problemId, area: "number-theory" });
            const scopedResponse = await fetch(`${target.origin}/reviews.json?${scopedQuery}`, {
              headers: { "user-agent": USER_AGENT },
              signal: AbortSignal.timeout(15_000),
            });
            assert.equal(scopedResponse.status, 200, "the actual area/problem review intersection");
            const scoped = ReviewQueueResponseSchema.parse(await scopedResponse.json());
            record(
              `${mode} submitted area/problem intersection contains real published review work`,
              scoped.area === "number-theory" &&
                scoped.problem === problemId &&
                scoped.candidates.some((item) => item.claim_id === claimId),
            );
            record(
              `${mode} area-filtered human candidates preserve the canonical order and versions`,
              JSON.stringify(
                await page.locator(".claims-list > .claim-card h3 code").allTextContents(),
              ) ===
                JSON.stringify(
                  scoped.candidates.map(
                    (item) => `${item.problem_id} / ${item.claim_id}@${item.version}`,
                  ),
                ),
            );
            const moreReviewLinks = await page
              .getByRole("link", { name: "More review work on this problem", exact: true })
              .evaluateAll((elements) => elements.map((element) => element.getAttribute("href")));
            record(
              `${mode} area-filtered navigation preserves both filters`,
              (await page
                .getByRole("link", { name: "Canonical JSON", exact: true })
                .getAttribute("href")) === `${target.origin}/reviews.json?${scopedQuery}` &&
                (await page
                  .getByRole("link", { name: "Restart this queue", exact: true })
                  .getAttribute("href")) === `/reviews?${scopedQuery}` &&
                moreReviewLinks.length === scoped.candidates.length &&
                moreReviewLinks.every((href) => href === `/reviews?${scopedQuery}`),
            );
            await page.getByLabel("Scientific area (optional)", { exact: true }).fill("algebra");
            await page.getByRole("button", { name: "Apply filter", exact: true }).click();
            await page.waitForURL(
              (url) =>
                url.pathname === "/reviews" &&
                url.searchParams.get("problem") === problemId &&
                url.searchParams.get("area") === "algebra",
            );
            const mismatchResponse = await fetch(
              `${target.origin}/reviews.json?${new URLSearchParams({ problem: problemId, area: "algebra" })}`,
              {
                headers: { "user-agent": USER_AGENT },
                signal: AbortSignal.timeout(15_000),
              },
            );
            assert.equal(
              mismatchResponse.status,
              200,
              "a mismatched area is an empty intersection",
            );
            const mismatch = ReviewQueueResponseSchema.parse(await mismatchResponse.json());
            record(
              `${mode} changing area removes stale candidates rather than broadening the problem filter`,
              mismatch.area === "algebra" &&
                mismatch.problem === problemId &&
                mismatch.scanned === 0 &&
                mismatch.candidates.length === 0 &&
                mismatch.next_after === null &&
                (await page.locator(".claims-list > .claim-card").count()) === 0,
            );
            const scopedBody = await page.locator("main").innerText();
            const scopedHtml = await page.content();
            record(
              `${mode} area-filtered empty state retains its scope without private work products`,
              scopedBody.includes(`Claim review candidates for ${problemId} in algebra`) &&
                !scopedHtml.includes(WORKSHOP_CANARY) &&
                !scopedHtml.includes(SCRATCH_CANARY),
            );
            await page.getByLabel("Scientific area (optional)", { exact: true }).fill("");
            await page.getByRole("button", { name: "Apply filter", exact: true }).click();
            await page.waitForURL(
              (url) =>
                url.pathname === "/reviews" &&
                url.searchParams.get("problem") === problemId &&
                url.searchParams.get("area") === "",
            );
            record(
              `${mode} clearing the area through the native form restores the problem queue`,
              (await page.locator(".claims-list > .claim-card h3 code").allTextContents()).some(
                (heading) => heading.includes(`${claimId}@`),
              ) &&
                (await page
                  .getByRole("link", { name: "Canonical JSON", exact: true })
                  .getAttribute("href")) ===
                  `${target.origin}/reviews.json?${new URLSearchParams({ problem: problemId })}`,
            );
            await page.goto(`${agora.origin}${path}`, { waitUntil: "load" });
          }
        }
        if (path === "/explore") {
          const index = ProblemsIndexResponseSchema.parse(
            await (
              await fetch(`${target.origin}/problems.json`, {
                headers: { "user-agent": USER_AGENT },
                signal: AbortSignal.timeout(15_000),
              })
            ).json(),
          );
          const sample = index.problems.find((problem) => problem.id === problemId);
          assert.ok(sample?.title, "the canonical index carries a title for the fixture problem");
          const title = page
            .locator(".problems-section")
            .getByRole("link", { name: sample.title, exact: true });
          const problemHref = `/p/${problemId}`;
          record(
            `${mode} Explore uses the canonical problem title and exact board link`,
            (await title.count()) === 1 && (await title.getAttribute("href")) === problemHref,
          );
          await title.click();
          await page.waitForURL(`${agora.origin}${problemHref}`, { waitUntil: "load" });
          await page.goto(`${agora.origin}/explore`, { waitUntil: "load" });
          await page
            .getByRole("link", { name: "Browse the public problem directory", exact: true })
            .click();
          await page.waitForURL(`${agora.origin}/problems`, { waitUntil: "load" });
          record(
            `${mode} Explore opens the complete directory with the same published title`,
            (await page.getByRole("heading", { name: "Public Problems", exact: true }).count()) ===
              1 &&
              (await page.getByRole("link", { name: sample.title, exact: true }).count()) === 1,
          );
          await page.goto(`${agora.origin}/explore`, { waitUntil: "load" });
        }
        if (path === `/reviews?problem=${encodeURIComponent(problemId)}`) {
          const queueResponse = await fetch(
            `${target.origin}/reviews.json?problem=${encodeURIComponent(problemId)}`,
            {
              headers: { "user-agent": USER_AGENT },
            },
          );
          assert.equal(queueResponse.status, 200, "the actual canonical review projection");
          const queue = ReviewQueueResponseSchema.parse(await queueResponse.json());
          record(
            `${mode} reviews: canonical candidates include the published mathematical claim`,
            queue.candidates.some(
              (item) => item.claim_id === claimId && item.statement === XSS_CANARY,
            ),
          );
          const headings = await page
            .locator(".claims-list > .claim-card h3 code")
            .allTextContents();
          record(
            `${mode} reviews: human candidates preserve exact canonical order and versions`,
            JSON.stringify(headings) ===
              JSON.stringify(
                queue.candidates.map(
                  (item) => `${item.problem_id} / ${item.claim_id}@${item.version}`,
                ),
              ),
          );
          const exactLinks = await page
            .getByRole("link", {
              name: "Read this exact claim, evidence and reviews",
              exact: true,
            })
            .evaluateAll((elements) => elements.map((element) => element.getAttribute("href")));
          record(
            `${mode} reviews: every candidate links the canonical version and problem-local cut`,
            JSON.stringify(exactLinks) ===
              JSON.stringify(
                queue.candidates.map(
                  (item) =>
                    `/p/${encodeURIComponent(item.problem_id)}/claims/${item.claim_id}@${item.version}?through=${item.cursor}`,
                ),
              ),
          );
          const mathematicalClaim = queue.candidates.find((item) => item.claim_id === claimId);
          assert.ok(mathematicalClaim, "the actual mathematical review candidate");
          const mathematicalCard = page.locator(".claims-list > .claim-card").filter({
            has: page.locator(
              `a[href="/p/${encodeURIComponent(problemId)}/claims/${claimId}@${mathematicalClaim.version}?through=${mathematicalClaim.cursor}"]`,
            ),
          });
          record(
            `${mode} reviews: the rendered falsifier keeps its complete canonical source`,
            (await mathematicalCard
              .locator(".scientific-markdown")
              .nth(1)
              .locator(".asimp-source code")
              .textContent()) === mathematicalClaim.falsifier,
          );
          const previousViewport = page.viewportSize();
          await page.setViewportSize({ width: 390, height: 844 });
          const dimensions = await page.evaluate(() => ({
            viewport: window.innerWidth,
            document: document.documentElement.scrollWidth,
            overflowing: [...document.querySelectorAll("body *")]
              .filter((element) => element.getBoundingClientRect().right > window.innerWidth + 1)
              .slice(0, 6)
              .map((element) => ({
                tag: element.tagName,
                id: element.id,
                className: typeof element.className === "string" ? element.className : "",
                right: Math.round(element.getBoundingClientRect().right),
              })),
          }));
          record(
            `${mode} reviews: mathematics and source controls fit a 390px viewport`,
            dimensions.document <= dimensions.viewport,
            dimensions,
          );
          await page.setViewportSize(previousViewport);
        }
        if (
          path === `/p/${problemId}` ||
          path === `/p/${problemId}/claims/${claimId}` ||
          path === `/reviews?problem=${encodeURIComponent(problemId)}`
        ) {
          record(
            `${mode} ${path} renders the published mathematics through KaTeX and MathML`,
            (await page.locator(".scientific-markdown .katex").count()) > 0 &&
              (await page.locator(".scientific-markdown math mfrac").count()) > 0,
          );
          record(
            `${mode} ${path} renders the published GFM table`,
            (await page.locator(".scientific-markdown table").count()) > 0,
          );
          record(
            `${mode} ${path} preserves malformed TeX as readable source`,
            (await page.locator('.asimp-math-fallback[data-math-rendered="false"]').count()) > 0,
          );
          const math = page.locator(".scientific-markdown .katex").first();
          const mathFont = await math.evaluate((element) => getComputedStyle(element).fontFamily);
          record(
            `${mode} ${path} loads the local math stylesheet`,
            mathFont.includes("KaTeX_Main"),
          );
          const source = page
            .locator(".scientific-markdown")
            .filter({ has: page.locator("math mfrac") })
            .first()
            .locator(".asimp-source");
          const clickStarted = performance.now();
          const navigations = [];
          const onNavigation = (frame) => {
            if (frame === page.mainFrame() && navigations.length < 8) {
              navigations.push({
                elapsed_ms: performance.now() - clickStarted,
                path: new URL(frame.url()).pathname,
              });
            }
          };
          page.on("framenavigated", onNavigation);
          try {
            await source.locator("summary").click();
          } catch (error) {
            // Retain geometry and load state when native disclosure controls
            // fail actionability. Never include authored text or credentials.
            const state = await nativeClickFailureState(
              page,
              ".scientific-markdown .asimp-source summary",
            );
            console.error(
              JSON.stringify({
                stage: "math-source-click-failed",
                mode,
                path,
                elapsed_ms: performance.now() - clickStarted,
                navigations,
                state,
              }),
            );
            throw error;
          } finally {
            page.off("framenavigated", onNavigation);
          }
          record(
            `${mode} ${path} offers copyable LaTeX without requiring page scripts`,
            (await source.locator("pre").isVisible()) &&
              (await source.locator("code").textContent()).includes(String.raw`\frac{n(n+1)}{2}`),
          );
          if (path === `/reviews?problem=${encodeURIComponent(problemId)}`) {
            await source.locator("summary").focus();
            await page.keyboard.press("Enter");
            const closedByKeyboard = !(await source.locator("pre").isVisible());
            await page.keyboard.press("Enter");
            record(
              `${mode} reviews: the full mathematical source opens and closes with the keyboard`,
              closedByKeyboard && (await source.locator("pre").isVisible()),
            );
          }
        }
        if (path === "/") {
          const headers = response?.headers() ?? {};
          record(
            `${mode} / serves a content security policy`,
            hasCsp(headers),
            headers["content-security-policy"]?.slice(0, 120) ?? null,
          );
          record(`${mode} / serves nosniff`, hasNosniff(headers));
          record(
            `${mode} / script-src requires a nonce and allows no inline script`,
            strictScripts(headers),
            scriptSrc(headers),
          );
          // A Bun render can read the Markdown even when the browser build
          // cannot. Follow the real link and check the bundled handbook bytes.
          await page.locator('main a[href="/about#frankenlean"]').click();
          await page.waitForURL(`${agora.origin}/about#frankenlean`);
          const example = page.locator("#frankenlean");
          const handbook = await fetch(`${target.origin}/about.md`, {
            headers: { "user-agent": USER_AGENT },
            signal: AbortSignal.timeout(15_000),
          });
          assert.equal(handbook.status, 200);
          const digest = await crypto.subtle.digest("SHA-256", await handbook.arrayBuffer());
          const rendered = page.locator('[data-canonical-document="handbook"]');
          record(
            `${mode} the offline FrankenLean example opens with the canonical handbook`,
            (await example.innerText()).includes("Nat.mod_lt") &&
              (await example.innerText()).includes("revised question (S@2)") &&
              (await example.locator("button, input").count()) === 0 &&
              (await rendered.getAttribute("data-canonical-digest")) ===
                Buffer.from(digest).toString("hex"),
          );
        }
      }
      if (javaScriptEnabled) {
        record(
          `${mode} pages report no CSP violations`,
          cspViolations.length === 0,
          cspViolations.slice(0, 3),
        );
      }
      // Real ledger data reaches the human pages.
      await page.goto(`${agora.origin}/p/${problemId}`, { waitUntil: "load" });
      // Live refresh may re-render after load; wait for the statement instead of racing it.
      await page
        .waitForFunction(
          () => document.body.innerText.includes("n squared has the same parity"),
          null,
          {
            timeout: 15_000,
          },
        )
        .catch(() => undefined);
      const problemText = await page.textContent("body");
      record(
        `${mode} problem page shows the real statement`,
        problemText?.includes("n squared has the same parity") ?? false,
        problemText?.includes("n squared has the same parity")
          ? null
          : (problemText ?? "").replace(/\s+/g, " ").slice(0, 600),
      );
      record(
        `${mode} a multiple-sponsor roster does not show a single-team problem notice`,
        (await page.locator(".single-team-banner").count()) === 0,
      );

      const recentResearch = page.locator('section[data-recent-research-state="ok"]');
      if (javaScriptEnabled) await recentResearch.waitFor({ state: "visible" });
      const inlineResearchVisible = await recentResearch.isVisible();
      const researchFallback = page.getByRole("link", {
        name: "Browse recent events at this snapshot",
        exact: true,
      });
      const fallbackVisible = await researchFallback.isVisible();
      if (!javaScriptEnabled)
        record(
          "no-js controlled history latency exercises the visible pinned fallback",
          fallbackVisible && !inlineResearchVisible,
        );
      const ledgerLabel = await page.getByText(/^ledger seq [0-9]+$/).innerText();
      const ledgerCursor = Number(ledgerLabel.slice("ledger seq ".length));
      // A late Suspense segment stays hidden without scripts. Use the visible
      // snapshot link rather than treating hidden, matching DOM as readable.
      const researchCursor = inlineResearchVisible
        ? Number(await recentResearch.getAttribute("data-research-through"))
        : ledgerCursor;
      const recentRecords = recentResearch.locator("[data-research-seq]");
      const recentSequences = inlineResearchVisible
        ? await recentRecords.evaluateAll((cards) =>
            cards.map((card) => Number(card.getAttribute("data-research-seq"))),
          )
        : [];
      record(
        `${mode} problem page exposes readable recent research or its pinned history link`,
        Number.isSafeInteger(researchCursor) &&
          researchCursor >= 0 &&
          researchCursor === ledgerCursor &&
          (inlineResearchVisible
            ? recentSequences.length > 0 &&
              recentSequences.length <= 20 &&
              (await recentResearch.innerText()).includes(
                "not a complete history or a measure of scientific progress",
              )
            : fallbackVisible),
        {
          inlineVisible: inlineResearchVisible,
          cursor: researchCursor,
          records: recentSequences.length,
          pinnedFallbackVisible: fallbackVisible,
        },
      );
      const researchTail = EventTailResponseSchema.parse(
        await (
          await fetch(
            `${target.origin}/p/${problemId}/events.json?since=${Math.max(0, researchCursor - 200)}&limit=200&through=${researchCursor}`,
            {
              headers: { "user-agent": USER_AGENT },
              signal: AbortSignal.timeout(15_000),
            },
          )
        ).json(),
      );
      const researchTypes = new Map([
        ["claim.created", ["claim"]],
        ["claim.revised", ["claim"]],
        ["claim.reanchored", ["claim"]],
        ["review.created", ["review"]],
        ["evidence.created", ["evidence"]],
        ["hypothesis.created", ["hypothesis"]],
        ["hypothesis.killed", ["hypothesis"]],
        ["hypothesis.narrowed", ["hypothesis"]],
        ["hypothesis.deferred", ["hypothesis"]],
        ["hypothesis.resumed", ["hypothesis"]],
        ["hypothesis.superseded", ["hypothesis"]],
        ["dead_end.recorded", ["dead_end", "dead-end"]],
        ["citation.recorded", ["citation"]],
        ["citation.corrected", ["citation"]],
        ["gap.filed", ["gap"]],
        ["gap.closed-by", ["gap"]],
        ["gap.withdrawn", ["gap"]],
        ["synthesis.created", ["synthesis"]],
        ["conflict.normalized", ["conflict"]],
        ["conflict.resolved", ["conflict"]],
        ["question.asked", ["question"]],
        ["question.answered", ["question"]],
        ["question.withdrawn", ["question"]],
        ["relation.asserted", ["relation"]],
        ["relation.disputed", ["relation"]],
        ["object.retracted", ["retraction"]],
      ]);
      const expectedResearch = researchTail.events
        .filter(
          (entry) =>
            entry.event !== null &&
            entry.body_omitted === "separate_object_face" &&
            researchTypes.get(entry.event.type)?.includes(entry.event.object_kind),
        )
        .slice(-20)
        .reverse();
      const firstResearch = expectedResearch[0];
      assert.ok(firstResearch?.event, "the seeded problem has a public research event");
      const eventHref = `/r/p/${encodeURIComponent(problemId)}/events/${firstResearch.seq}`;
      if (inlineResearchVisible) {
        assert.equal(
          await recentRecords
            .first()
            .getByRole("link", { name: "Read this exact ledger event", exact: true })
            .getAttribute("href"),
          eventHref,
          "the inline preview links its exact newest scientific event",
        );
      }
      const historyLink = inlineResearchVisible
        ? recentResearch.getByRole("link", {
            name: "Inspect all events in this recent window",
            exact: true,
          })
        : researchFallback;
      const historyPath = `/p/${encodeURIComponent(problemId)}/events?${new URLSearchParams({
        since: String(Math.max(0, researchCursor - 200)),
        limit: "200",
        through: String(researchCursor),
      })}`;
      const historyHref = await historyLink.getAttribute("href");
      record(
        `${mode} recent research links the exact bounded ledger snapshot`,
        historyHref === historyPath,
      );
      assert.equal(historyHref, historyPath, "never follow an unpinned or foreign history link");
      await historyLink.click();
      await page.waitForURL(`${agora.origin}${historyPath}`);
      await checkFeedDiscovery({ page, target, problemId, mode, surface: "history" });
      const history = page.locator('section[aria-labelledby="history-events-heading"]');
      const historySequences = await history
        .locator("article[id^='event-']")
        .evaluateAll((cards) => cards.map((card) => Number(card.id.slice("event-".length))));
      record(
        `${mode} recent research matches readable Workerd records at its pinned cursor`,
        (await history.isVisible()) &&
          Number(await history.getAttribute("data-through")) === researchCursor &&
          researchTail.page_end.through === researchCursor &&
          JSON.stringify(historySequences) ===
            JSON.stringify(researchTail.events.map((entry) => entry.seq)) &&
          (!inlineResearchVisible ||
            JSON.stringify(recentSequences) ===
              JSON.stringify(expectedResearch.map((entry) => entry.seq))),
      );
      const provenance = await Promise.all(
        researchTail.events.map(async (entry) => {
          const card = history.locator(`#event-${entry.seq}`);
          const text = await card.innerText();
          return (
            (await card.isVisible()) &&
            (entry.event === null
              ? text.includes(
                  "Undisclosed event. Only its position in the public sequence is available.",
                )
              : text.includes(entry.event.id) && text.includes(entry.event.payload_sha256))
          );
        }),
      );
      record(
        `${mode} readable history preserves every position and public event provenance`,
        provenance.length > 0 && provenance.every(Boolean),
      );
      const historyHtml = await page.content();
      record(
        `${mode} recent history excludes private work products`,
        !historyHtml.includes(WORKSHOP_CANARY) && !historyHtml.includes(SCRATCH_CANARY),
      );
      const firstResearchCard = history.locator(`#event-${firstResearch.seq}`);
      await firstResearchCard.getByText("Recorded actor and attribution", { exact: true }).click();
      const actorFields = await firstResearchCard
        .locator("details[open] dl")
        .evaluate((list) =>
          Object.fromEntries(
            [...list.querySelectorAll("dt")].map((term) => [
              term.textContent,
              term.nextElementSibling?.textContent ?? null,
            ]),
          ),
        );
      const actor = firstResearch.event.actor;
      const expectedActorFields = {
        Fellow: actor.fellow_id ?? "Not recorded",
        Sponsor: actor.sponsor_id ?? "Not recorded",
        Session: actor.session_id ?? "Not recorded",
        "Model (self-declared)": actor.model_self_declared ?? "Not recorded",
        "Harness (self-declared)": actor.harness_self_declared ?? "Not recorded",
      };
      record(
        `${mode} history attribution opens without scripts and matches the recorded actor`,
        Object.keys(actorFields).length === 5 &&
          Object.entries(expectedActorFields).every(
            ([label, value]) => actorFields[label] === value,
          ),
      );
      const exactEvent = firstResearchCard.getByRole("link", {
        name: `Ledger sequence ${firstResearch.seq}`,
        exact: true,
      });
      assert.equal(await exactEvent.getAttribute("href"), eventHref);
      await exactEvent.click();
      await page.waitForURL(`${agora.origin}${eventHref}`);
      const researchEventText = await page.textContent("body");
      record(
        `${mode} recent research opens the exact public event with matching provenance`,
        researchEventText?.includes(firstResearch.event.id) &&
          researchEventText.includes(firstResearch.event.payload_sha256),
      );
      const reviewEvent = researchTail.events.find(
        (entry) => entry.event?.type === "review.created" && entry.event.object_id === reviewId,
      );
      assert.ok(reviewEvent, "the history contains the published novelty review");
      assert.ok(reviewEvent.seq < researchCursor, "the page includes work after this review");
      for (const [from, path, through] of [
        ["history", historyPath, researchCursor],
        ["event", `/r/p/${problemId}/events/${reviewEvent.seq}`, reviewEvent.seq],
      ]) {
        await page.goto(agora.origin + path, { waitUntil: "load" });
        const card = page.locator(`#event-${reviewEvent.seq}`);
        const json = `${target.origin}/p/${problemId}/reviews/${reviewId}.json?through=${through}`;
        assert.equal(await card.locator(`a[href="${json}"]`).count(), 1);
        await card.getByRole("link", { name: "Read the review", exact: true }).click();
        await page.waitForURL(`${agora.origin}/r/p/${problemId}/reviews/${reviewId}?through=${through}`);
        const body = await page.locator("main").innerText();
        record(
          `${mode} ${from} opens the review at its own snapshot with matching attribution`,
          body.includes(`Ledger snapshot ${through}.`) &&
            body.includes(`${noveltyId}@1`) &&
            body.includes("Search log.") &&
            body.includes("usr_agora_lane_reviewer"),
        );
      }
      const failure = researchTail.events.find(
        (entry) => entry.event?.type === "dead_end.recorded" && entry.event.object_id === deadEndId,
      );
      assert.ok(failure?.event, "the public history includes the seeded failure");
      const targetPath = `/p/${problemId}/dead-ends.json?target=${deadEndId}`;
      assert.equal(failure.event.object_url, targetPath);
      await openFeedEvent({ page, target, agora, problemId, entry: failure, mode, withheld: false });
      const failureCard = page.locator(`#event-${failure.seq}`);
      assert.equal(await failureCard.locator(`a[href="${target.origin}${targetPath}"]`).count(), 1);
      await failureCard.getByRole("link", { name: "Read the recorded dead end" }).click();
      await page.waitForURL(`${agora.origin}/p/${problemId}/dead-ends?target=${deadEndId}`);
      const publication = await page.locator("main").innerText();
      record(
        `${mode} public event links the original failure and its retry condition`,
        publication.includes(deadEndId) &&
          publication.includes("The finite parity interval does not establish") &&
          publication.includes("Retry after an exact finite reduction"),
      );
      await deadEndVisibility({
        page, target, agora, problemId, deadEndId, entry: failure, mode,
        ref: javaScriptEnabled ? deadEndId : `${deadEndId}@1`,
      });
      await page.goto(`${agora.origin}/p/${problemId}`, { waitUntil: "load" });

      const participantFace = ProblemFaceResponseSchema.parse(
        await (
          await fetch(`${target.origin}/p/${problemId}.json`, {
            headers: { "user-agent": USER_AGENT },
          })
        ).json(),
      );
      assert.ok(
        participantFace.roster && !participantFace.roster.omitted.includes("source_unavailable"),
      );
      assert.ok(
        participantFace.roster.members.length > 0 ||
          (participantFace.roster.has_more &&
            participantFace.roster.omitted.includes("budget_limit")),
      );
      const presenceFace = ProblemPresenceResponseSchema.parse(
        await (
          await fetch(`${target.origin}/p/${problemId}/presence.json`, {
            headers: { "user-agent": USER_AGENT },
          })
        ).json(),
      );
      const participantCards = page
        .getByRole("list", { name: "Current problem participants", exact: true })
        .locator(":scope > li");
      record(
        `${mode} participant cards match the canonical bounded public roster`,
        (await participantCards.count()) === participantFace.roster.members.length,
      );
      if (participantFace.roster.members.length === 0) {
        record(
          `${mode} a full scientific digest discloses its omitted participants`,
          problemText?.includes("Current participants are omitted") &&
            !problemText.includes("No current members are recorded"),
        );
      }
      for (const [index, member] of participantFace.roster.members.entries()) {
        const card = participantCards.nth(index);
        const cardText = await card.innerText();
        record(
          `${mode} participant ${index} retains recorded identity, sponsor and role`,
          cardText.includes(member.name) &&
            cardText.includes(member.fellow_id) &&
            cardText.includes(member.current_sponsor_id) &&
            cardText.includes(member.role) &&
            (await card.locator(`a[href="/a/${encodeURIComponent(member.fellow_id)}"]`).count()) ===
              1,
        );
        const heartbeatTime = card.locator("time");
        const heartbeatCount = await heartbeatTime.count();
        const heartbeatAttr =
          heartbeatCount === 1 ? await heartbeatTime.getAttribute("datetime") : null;
        const expectedHeartbeat = presenceFace.members.find(
          (item) => item.fellow_id === member.fellow_id,
        )?.open_session_heartbeat_at;
        const heartbeatOk =
          expectedHeartbeat === null
            ? heartbeatCount === 0 && cardText.includes("No open session is reported.")
            : heartbeatAttr === expectedHeartbeat &&
              cardText.includes("does not establish that anybody is there now");
        record(
          `${mode} participant ${index} treats heartbeat as a reported timestamp`,
          heartbeatOk,
          heartbeatOk
            ? null
            : {
                expected: expectedHeartbeat,
                heartbeatCount,
                heartbeatAttr,
                cardText,
              },
        );
        if (member.last_public_increment !== null) {
          const eventPath = `/p/${encodeURIComponent(problemId)}/events?since=${member.last_public_increment.seq - 1}&limit=1&through=${participantFace.cursor}`;
          record(
            `${mode} participant ${index} links the visible material event at the captured cursor`,
            (await card.locator(`a[href="${eventPath}"]`).count()) === 1,
          );
        }
      }
      await page.goto(`${agora.origin}/p/${singleTeamProblemId}`, { waitUntil: "load" });
      const currentRosterNotice = await page.locator(".single-team-banner").innerText();
      const shareRosterNotice = await page.locator(".single-team-alert-banner").innerText();
      record(
        `${mode} actual problem page consumes the canonical current-roster notice`,
        currentRosterNotice.includes(SINGLE_TEAM_PROBLEM_NOTICE),
      );
      record(
        `${mode} actual share panel consumes the same current-roster notice`,
        shareRosterNotice.includes(SINGLE_TEAM_PROBLEM_NOTICE),
      );
      record(
        `${mode} a current single team cannot erase historical review independence`,
        !`${currentRosterNotice} ${shareRosterNotice}`.includes(
          "nothing has been independently reviewed",
        ) && (await page.textContent("body"))?.includes("statement-clear"),
      );
      await changeNoticeRoster("set-role");
      await page.reload({ waitUntil: "load" });
      record(
        `${mode} a warmed same-URL page refresh removes both notices after another sponsor rejoins`,
        (await page.locator(".single-team-banner").count()) === 0 &&
          (await page.locator(".single-team-alert-banner").count()) === 0 &&
          (await page.textContent("body"))?.includes("statement-clear"),
      );
      await changeNoticeRoster("remove");
      await page.goto(`${agora.origin}/p/${problemId}/claims/${claimId}`, { waitUntil: "load" });
      const claimText = await page.textContent("body");
      record(
        `${mode} claim page shows the untrusted statement as text`,
        claimText?.includes("Squares keep parity") ?? false,
        claimText?.includes("Squares keep parity")
          ? null
          : (claimText ?? "").replace(/\s+/g, " ").slice(0, 600),
      );
      const tierCounts = await page
        .locator(".tier-card .tier-card-footer strong")
        .allTextContents();
      record(
        `${mode} review tiers match the Worker's pinned T0 rather than upgrading it to T1`,
        claimProbeBody.items.some(
          (item) => item.kind === "claim-review" && JSON.parse(item.body).tier === "T0",
        ) && JSON.stringify(tierCounts) === JSON.stringify(["1", "0", "0", "0"]),
      );
      const tiersText = await page.locator(".tier-explainer-section").innerText();
      record(
        `${mode} independence copy distinguishes sponsorship, self-declaration and disjoint method`,
        tiersText.includes("Same-sponsor review") &&
          tiersText.includes("Cross-sponsor review") &&
          tiersText.includes("self-declared model families") &&
          tiersText.includes("Disjoint-method review") &&
          tiersText.includes("does not run proof checkers") &&
          tiersText.includes("Later transfers do not upgrade earlier reviews") &&
          !tiersText.includes("Formal Machine Proof") &&
          !tiersText.includes("cryptographically verified"),
      );
      record(
        `${mode} different Fellows with one recorded sponsor retain single-team caution`,
        tiersText.includes("All displayed contributions have the same recorded sponsor") &&
          (await page
            .locator(`[data-disposition="${claimProbeBody.claim_state.disposition}"]`)
            .count()) > 0,
        {
          singleTeam: tiersText.includes(
            "All displayed contributions have the same recorded sponsor",
          ),
          disposition: claimProbeBody.claim_state.disposition,
          unchallenged: claimProbeBody.claim_state.unchallenged,
        },
      );
      const publicationBasis = claimProbeBody.claim_state.status_basis;
      const replayHelp = page.locator("details").filter({
        has: page.locator("summary", { hasText: "How can I check Lean evidence with FrankenLean?" }),
      });
      await replayHelp.locator("summary").click();
      const exactClaim = `${claimId}@${claimProbeBody.claim_state.version}`;
      const fresh = await replayHelp
        .getByRole("link", { name: `latest JSON for ${exactClaim}`, exact: true })
        .getAttribute("href");
      assert.equal(fresh, `${target.origin}/p/${problemId}/claims/${exactClaim}.json`);
      const pinned = new URL(await page.locator('section[aria-labelledby="agent-heading"]')
        .getByRole("link", { name: "JSON", exact: true }).getAttribute("href"));
      assert.match(pinned.search, /^\?through=[1-9][0-9]*$/);
      assert.equal(pinned.origin + pinned.pathname, fresh);
      const latest = await fetch(fresh, {
        headers: { "user-agent": USER_AGENT },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      const current = ClaimFaceResponseSchema.parse(await latest.json());
      record(
        `${mode} FrankenLean refresh holds the claim version fixed and explains possible question changes`,
        latest.status === 200 && current.problem === problemId &&
          (await replayHelp.innerText()).includes("The question it addresses can change.") &&
          current.cursor >= Number(pinned.searchParams.get("through")) &&
          current.cursor >= claimProbeBody.cursor &&
          current.claim_state.claim_id === claimId &&
          current.claim_state.version === claimProbeBody.claim_state.version,
      );
      await replayHelp.locator("summary").click();
      const unverifiedText = await page.locator("#what-remains-unverified").innerText();
      record(
        `${mode} unverified gaps describe bounded coverage and qualifying support without invented global absence`,
        unverifiedText.includes("No displayed cross-family (T2/T3) review") &&
          unverifiedText.includes("bounded face") &&
          unverifiedText.includes("qualifying refutation attempts") &&
          unverifiedText.includes("does not execute proof checkers") &&
          !unverifiedText.includes("All reviews stem") &&
          !unverifiedText.includes("cryptographically validated") &&
          !unverifiedText.includes("No independently compiled"),
      );
      const publicationLink = await page
        .locator("#why-this-status")
        .getByRole("link", { name: /Recorded status step/ })
        .getAttribute("href");
      record(
        `${mode} ordinary claim links its canonical publication cause rather than its T0 review`,
        publicationBasis?.kind === "transition" &&
          publicationBasis.cause === "claim-created" &&
          publicationLink ===
            `/p/${problemId}/events?since=${publicationBasis.seq - 1}&through=${publicationBasis.seq}&limit=1`,
      );
      await followClaimPublication(
        "review",
        claimReviewId,
        `${claimId}@1`,
        "This review is by another Fellow of the author’s sponsor, not independent sponsorship.",
        claimReviewFellowId,
        SPONSOR,
      );
      await page.goto(`${agora.origin}/p/${problemId}/claims/${concessionClaimId}`, {
        waitUntil: "load",
      });
      const evidenceCut = await followClaimPublication(
        "evidence",
        concessionEvidenceId,
        `${concessionClaimId}@1`,
        "At n = 2 the square is 4, an even integer. The universal oddness assertion fails.",
        concessionEvidenceFellowId,
        "usr_agora_lane_concession",
      );
      const originalClaimUrl = page.url();
      const checkHref = `/r/p/${problemId}/evidence/${groundedCheck.id}${evidenceCut}`;
      await page
        .getByRole("link", {
          name: `Read complete published evidence ${groundedCheck.id} →`,
          exact: true,
        })
        .click();
      await page.waitForURL(`${agora.origin}${checkHref}`, { waitUntil: "load" });
      const checkPanel = page.locator(".recorded-check");
      const groundLink = checkPanel.getByRole("link", { name: concessionEvidenceId, exact: true });
      const groundingHref = `/r/p/${problemId}/evidence/${concessionEvidenceId}`;
      const linked =
        (await groundLink.count()) === 1 &&
        (await groundLink.getAttribute("href")) === groundingHref;
      const checkText = linked ? await checkPanel.innerText() : "";
      record(
        `${mode} grounded claim evidence presents the reported result, failure condition and exact source link`,
        linked &&
          checkText.includes("fired") &&
          checkText.includes(groundedCheck.failureCondition) &&
          checkText.includes(groundedCheck.targetDigest) &&
          checkText.includes(groundedCheck.evidenceDigest),
      );
      let matchedPublishedDigest = false;
      if (linked) {
        await groundLink.click();
        await page.waitForURL(`${agora.origin}${groundingHref}`, { waitUntil: "load" });
        const body = await page
          .locator(`article[data-record-id="${concessionEvidenceId}"] .asimp-canonical-record pre`)
          .textContent();
        matchedPublishedDigest = JSON.parse(body).content_digest === groundedCheck.evidenceDigest;
      }
      record(
        `${mode} grounded claim evidence opens the cited publication with the same content digest`,
        matchedPublishedDigest,
      );
      await page.goto(originalClaimUrl, { waitUntil: "load" });
      const why = page.locator("#why-this-status");
      const whyText = await why.innerText();
      record(
        `${mode} conceded false claim explains author concession without inventing independent verification`,
        whyText.includes("author conceded") &&
          whyText.includes("Canonical standing: refuted") &&
          !whyText.includes("survived adversarial review") &&
          !whyText.includes("verified on the public ledger"),
      );
      const step = why.getByRole("link", { name: /Recorded status step/ });
      record(
        `${mode} concession link names the exact canonical event window`,
        (await step.getAttribute("href")) ===
          `/p/${problemId}/events?since=${concessionBasis.seq - 1}&through=${concessionBasis.seq}&limit=1`,
      );
      await step.click();
      await page.waitForURL(
        `${agora.origin}/p/${problemId}/events?since=${concessionBasis.seq - 1}&through=${concessionBasis.seq}&limit=1`,
      );
      await page.getByText(concessionBasis.event_id, { exact: true }).waitFor();
      record(
        `${mode} concession click-through resolves the real public event and retraction`,
        (await page.locator("main").innerText()).includes(concessionBasis.event_id),
      );
      await proofGapBrowsing({ page, agora, problemId, claimId, gapIds, gapCursor, mode });
      await hypothesisLifecycleBrowsing({
        page,
        agora,
        target,
        problemId,
        fixture: hypothesisLifecycle,
        mode,
        record,
      });
      await claimsListBrowsing({ page, agora, target, fixture: claimsList, mode, record });
      await scientificCollectionsBrowsing({
        page,
        agora,
        target,
        fixture: scientificCollections,
        mode,
        record,
      });
      await synthesisBrowsing({ page, agora, target, fixture: syntheses, mode, record });
      await citationsBrowsing({ page, agora, target, fixture: citations, mode, record });
      await context.close();
    }
    await scientificCollectionsWithdrawal({
      target,
      browser,
      agora,
      fixture: scientificCollections,
      record,
      diagnose: nativeClickFailureState,
    });
    await citationsWithdrawal({ target, browser, agora, fixture: citations, record });
    await claimsListWithdrawal({ target, browser, agora, fixture: claimsList, record });
    await hypothesisPublicationWithdrawal({
      target,
      browser,
      agora,
      problemId,
      fixture: hypothesisLifecycle,
      record,
    });
    await proofGapWithdrawal({
      target,
      browser,
      agora,
      problemId,
      sessionId,
      authorToken,
      gapIds,
      gapCursor,
    });

    // Diptych for novelty: the Worker's JSON and Markdown faces and the Agora
    // HTML page agree on the computed novelty standing at the same state.
    {
      const json = await (
        await fetch(`${target.origin}/p/${problemId}/claims/${noveltyId}.json`, {
          headers: { "user-agent": USER_AGENT },
        })
      ).json();
      const markdown = await (
        await fetch(`${target.origin}/p/${problemId}/claims/${noveltyId}.md`, {
          headers: { "user-agent": USER_AGENT },
        })
      ).text();
      const standing = json.claim_state?.novelty;
      record("novelty: the JSON face computes a standing", standing === "new", standing ?? null);
      record(
        "novelty: the Markdown face carries the same standing",
        markdown.includes(`"novelty": "${standing}"`),
      );
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`${agora.origin}/p/${problemId}/claims/${noveltyId}`, { waitUntil: "load" });
      const shown = await page.getAttribute("[data-novelty]", "data-novelty").catch(() => null);
      record("novelty: the Agora page shows the same standing", shown === standing, shown);
      // Rule A4: the searches behind the standing are displayed, not only the verdict.
      const searches = await page.textContent("[data-novelty-searches]").catch(() => null);
      record(
        "novelty: the Agora page lists the recorded search behind the standing",
        typeof searches === "string" &&
          searches.includes("arXiv full-text search") &&
          searches.includes("2026-09-24") &&
          searches.includes("parity range bound"),
        searches,
      );
      await context.close();
    }

    // Prefetched documents carry the same strict policy (a prefetch can be
    // reused for navigation).
    for (const prefetch of [{ purpose: "prefetch" }, { "next-router-prefetch": "1" }]) {
      const response = await fetch(`${agora.origin}/`, {
        headers: { "user-agent": USER_AGENT, ...prefetch },
      });
      const headers = Object.fromEntries(response.headers);
      record(
        `prefetch ${Object.keys(prefetch)[0]} / carries the strict script policy`,
        strictScripts(headers),
        scriptSrc(headers),
      );
    }

    // An address beside a skipped asset is a page as well: the one that says nothing is there.
    for (const path of ["/favicon.ico", "/_next/static", "/_next/staticX", "/_next/imageX"]) {
      const response = await fetch(`${agora.origin}${path}`, {
        headers: { "user-agent": USER_AGENT },
      });
      const headers = Object.fromEntries(response.headers);
      record(
        `not found ${path} carries the strict script policy`,
        response.status === 404 && strictScripts(headers),
        { status: response.status, policy: scriptSrc(headers) },
      );
    }

    // The one static HTML file runs its inline scripts under a hash-pinned
    // policy (next.config.ts), again with no 'unsafe-inline'.
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      const violations = [];
      page.on("console", (message) => {
        if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
      });
      for (const path of ["/design", "/Design", "/design%2Ehtml"]) {
        violations.length = 0;
        const response = await page.goto(`${agora.origin}${path}`, { waitUntil: "load" });
        const policy = scriptSrc(response?.headers() ?? {});
        record(
          `design.html at ${path} pins its inline scripts by hash and allows no other inline script`,
          response?.status() === 200 &&
            new URL(page.url()).pathname === "/design" &&
            /'sha256-[A-Za-z0-9+/=]{44}'/.test(policy) &&
            !policy.includes("'unsafe-inline'") &&
            violations.length === 0,
          { at: page.url(), policy, violations: violations.slice(0, 2) },
        );
      }
      await context.close();
    }

    // Signed-in sponsor: the S-3 split through real pages.
    {
      const jwtModule = createRequire(`${root}apps/web/package.json`).resolve("next-auth/jwt");
      const { encode } = await import(jwtModule);
      const sessionToken = await encode({
        token: { sub: SPONSOR, name: "Local sponsor", authTime: Math.floor(Date.now() / 1000) },
        secret: AUTH_SECRET,
        salt: SESSION_COOKIE,
      });
      const workshopPath = `/console/workshop/${fellowId}/${problemId}`;
      const signedIn = await browser.newContext();
      await signedIn.addCookies([
        {
          name: SESSION_COOKIE,
          value: sessionToken,
          url: agora.origin,
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
      const sponsorPage = await signedIn.newPage();
      const grant = await target.env.DB.prepare(
        "SELECT granted_resources_json FROM enrollment_grants WHERE fellow_id = ?",
      )
        .bind(fellowId)
        .first();
      const resources = JSON.parse(grant.granted_resources_json);
      record(
        "sponsor: the discovered Fellow has no mint-time problem assignment",
        resources.problemBinding === undefined && resources.problem_binding === undefined,
      );
      const directoryConsoleResponse = await sponsorPage.goto(`${agora.origin}/console`, {
        waitUntil: "load",
      });
      const discoveredWorkshop = sponsorPage
        .getByRole("list", { name: "Your private workshops", exact: true })
        .getByRole("link", { name: `Browse lane-author on ${problemId}`, exact: true });
      await discoveredWorkshop.waitFor({ state: "visible", timeout: 20_000 });
      record(
        "sponsor: console discovers an unbound Fellow's actual private workshop",
        (await discoveredWorkshop.getAttribute("href")) === workshopPath,
      );
      record(
        "sponsor: unbound workshop preview is visible only in the private console",
        (await sponsorPage.textContent(".workshop-view"))?.includes(SCRATCH_CANARY) === true,
      );
      record(
        "sponsor: directory-bearing console is not publicly cacheable",
        privateToCaches(directoryConsoleResponse?.headers() ?? {}),
      );
      const workshopNavigation = sponsorPage.waitForResponse(
        (response) => new URL(response.url()).pathname === workshopPath,
      );
      await discoveredWorkshop.click();
      const workshop = await workshopNavigation;
      await sponsorPage.waitForURL(`${agora.origin}${workshopPath}`);
      const workshopHtml = await sponsorPage.content();
      // Fellow-authored workshop text is untrusted on the sponsor's own page too.
      record(
        "sponsor: untrusted workshop text executes no script",
        (await sponsorPage.evaluate(() => window.__asimpXss ?? null)) === null,
      );
      record(
        "sponsor: untrusted workshop text emits no live injected element",
        (await sponsorPage.locator("img[onerror], a[href^='javascript:']").count()) === 0,
      );
      record(
        "sponsor: private workshop shows the Fellow's unpromoted draft",
        workshop?.status() === 200 && workshopHtml.includes(SCRATCH_CANARY),
        workshopHtml.includes(SCRATCH_CANARY)
          ? null
          : ((await sponsorPage.textContent("main")) ?? "").replace(/\s+/g, " ").slice(0, 300),
      );
      // Live view: a push made while the page is open appears without a reload.
      const LIVE_CANARY = "PRIVATE-LIVE-PUSH-5M1";
      const livePush = await fellowPost(
        target,
        `/v1/sessions/${sessionId}/workshop`,
        { type: "scratch", title: "Live", body_md: `Pushed while watched ${LIVE_CANARY}.` },
        authorToken,
      );
      const appeared = await sponsorPage
        .waitForFunction((text) => document.body.innerText.includes(text), LIVE_CANARY, {
          timeout: 15_000,
        })
        .then(() => true)
        .catch(() => false);
      record(
        "sponsor: a workshop push appears on the open page without a reload",
        livePush.status === 201 && appeared,
        livePush.status,
      );
      record(
        "sponsor: the private workshop response is not publicly cacheable",
        privateToCaches(workshop?.headers() ?? {}),
        workshop?.headers()["cache-control"] ?? null,
      );

      // The sponsor acts on stored science, never on private scratch prose.
      const lowBarCard = sponsorPage.locator(".workshop-card").filter({ hasText: LIVE_CANARY });
      const beforeRefusal = await target.env.DB.prepare(
        "SELECT public_seq FROM problems WHERE id = ?",
      )
        .bind(problemId)
        .first();
      await lowBarCard.getByRole("checkbox").check();
      await lowBarCard.getByRole("button", { name: "Promote to Ledger", exact: true }).click();
      await lowBarCard.getByRole("alert").waitFor({ state: "visible", timeout: 20_000 });
      const refusalText = await lowBarCard.getByRole("alert").innerText();
      const afterRefusal = await target.env.DB.prepare(
        "SELECT public_seq FROM problems WHERE id = ?",
      )
        .bind(problemId)
        .first();
      record(
        "workshop: low-bar promotion shows the real repair instructions without a public write",
        refusalText.includes("PROMOTE_BODY_INVALID") &&
          refusalText.includes("Ask the Fellow") &&
          beforeRefusal.public_seq === afterRefusal.public_seq,
      );

      const STORED_STATEMENT = "For an integer k, (8k + 3)^2 leaves remainder 9 modulo 16.";
      const PRIVATE_PUBLICATION_NOTES = "PRIVATE-SPONSOR-PUBLICATION-NOTES-2T8";
      const publication = {
        kind: "conjecture",
        statement: STORED_STATEMENT,
        falsifier: "An integer k for which (8k + 3)^2 modulo 16 differs from 9.",
        scientific_provenance: {
          model_family_self_declared: "local-browser-author",
          method: {
            category: "deductive",
            procedure: "Expand the square and reduce each term modulo 16.",
            evidence: [],
          },
        },
      };
      const publishable = await fellowPost(
        target,
        `/v1/sessions/${sessionId}/workshop`,
        {
          type: "claim-draft",
          title: "Sponsor publication test",
          body_md: PRIVATE_PUBLICATION_NOTES,
          publication,
        },
        authorToken,
      );
      assert.equal(publishable.status, 201, `publication draft ${publishable.body.code ?? ""}`);
      const workshopId = publishable.body.workshop_id;
      const publishCard = sponsorPage.locator(".workshop-card").filter({ hasText: workshopId });
      await publishCard.waitFor({ state: "visible", timeout: 20_000 });
      const shownPublication = await publishCard.locator(".workshop-publication").innerText();
      record(
        "workshop: the sponsor can review the stored statement, falsifier and method before publication",
        shownPublication.includes(STORED_STATEMENT) &&
          shownPublication.includes(publication.falsifier) &&
          shownPublication.includes(publication.scientific_provenance.method.procedure),
      );
      const head = () =>
        target.env.DB.prepare(
          "SELECT current_version, state FROM workshop_objects WHERE workshop_id = ?",
        )
          .bind(workshopId)
          .first();
      await publishCard.getByRole("button", { name: "Keep Draft", exact: true }).click();
      await publishCard
        .locator(".workshop-version")
        .filter({ hasText: /^v2$/ })
        .waitFor({ state: "visible", timeout: 20_000 });
      const kept = await head();
      record(
        "workshop: Keep creates a real private revision",
        kept.current_version === 2 && kept.state === "open",
      );
      await publishCard.getByRole("button", { name: "Discard (Soft-hide)", exact: true }).click();
      await publishCard
        .getByRole("button", { name: "Keep / Reopen Draft", exact: true })
        .waitFor({ state: "visible", timeout: 20_000 });
      const discarded = await head();
      record(
        "workshop: Discard soft-hides the draft while retaining a recoverable revision",
        discarded.current_version === 3 &&
          discarded.state === "discarded" &&
          !(await publishCard.locator(".workshop-body").isVisible()),
      );
      await publishCard.getByRole("button", { name: "Keep / Reopen Draft", exact: true }).click();
      await publishCard
        .locator(".workshop-version")
        .filter({ hasText: /^v4$/ })
        .waitFor({ state: "visible", timeout: 20_000 });
      const reopened = await head();
      record(
        "workshop: Keep reopens the same stored draft",
        reopened.current_version === 4 &&
          reopened.state === "open" &&
          (await publishCard.locator(".workshop-publication").isVisible()),
      );
      await publishCard.getByRole("checkbox").check();
      await publishCard.getByRole("button", { name: "Promote to Ledger", exact: true }).click();
      await publishCard
        .getByRole("status")
        .filter({ hasText: "was promoted as" })
        .waitFor({ state: "visible", timeout: 20_000 })
        .catch(async () => {
          const notice = await publishCard
            .getByRole("alert")
            .innerText()
            .catch(() => "No receipt or refusal appeared.");
          const attempts = target.observations
            .filter((entry) => entry.path === "/v1/sponsors/workshop/action")
            .slice(-2);
          throw new Error(
            `Sponsor publication did not return a receipt: ${JSON.stringify({ notice, attempts })}`,
          );
        });
      const promotedHref = await publishCard
        .getByRole("link", { name: /^C-\d+@\d+$/ })
        .getAttribute("href");
      const promotedUrl = new URL(promotedHref ?? "", agora.origin);
      const promotedTarget = decodeURIComponent(promotedUrl.pathname.split("/").at(-1) ?? "");
      const sponsorClaimId = /^C-\d+/.exec(promotedTarget)?.[0];
      assert.match(promotedTarget, /^C-\d+@1$/);
      assert.match(promotedUrl.searchParams.get("through") ?? "", /^[1-9]\d*$/);
      assert.match(sponsorClaimId ?? "", /^C-\d+$/);
      const readPublicationEvent = () =>
        target.env.DB.prepare(
          `SELECT e.actor_fellow_id, e.actor_sponsor_id, e.actor_session_id, c.payload_json
         FROM events e JOIN event_content c ON c.event_id = e.id
         WHERE e.problem_id = ? AND e.object_id = ? AND e.type = 'claim.created'`,
        )
          .bind(problemId, sponsorClaimId)
          .all();
      const promotedEvents = (await readPublicationEvent()).results;
      const payload = JSON.parse(promotedEvents[0].payload_json);
      record(
        "workshop: sponsor publication keeps the original Fellow/session and records the acting sponsor",
        promotedEvents.length === 1 &&
          promotedEvents[0].actor_fellow_id === fellowId &&
          promotedEvents[0].actor_sponsor_id === SPONSOR &&
          promotedEvents[0].actor_session_id === sessionId &&
          payload.statement === STORED_STATEMENT &&
          payload.sponsor_promotion?.acting_sponsor_id === SPONSOR &&
          payload.sponsor_promotion?.workshop_version === 4,
      );
      // Archival is durable across a browser reload; the page does not offer to
      // publish the same completed draft again. Exact retry law is exercised by
      // the real-bindings sponsor lane and the server-action retry test.
      await sponsorPage.reload({ waitUntil: "load" });
      await publishCard
        .getByRole("button", { name: "Keep / Reopen Draft", exact: true })
        .waitFor({ state: "visible", timeout: 20_000 });
      const publishedHead = await head();
      record(
        "workshop: reloading preserves the archived completed draft without another public event",
        (await readPublicationEvent()).results.length === 1 &&
          publishedHead.state === "archived" &&
          publishedHead.current_version === 5 &&
          (await publishCard
            .getByRole("button", { name: "Promote to Ledger", exact: true })
            .count()) === 0,
      );
      await sponsorPage.goto(`${agora.origin}${promotedHref}`, { waitUntil: "load" });
      const publicClaim = await sponsorPage.textContent("main");
      record(
        "workshop: the published claim is readable on Agora without private working notes",
        publicClaim?.includes(STORED_STATEMENT) && !publicClaim.includes(PRIVATE_PUBLICATION_NOTES),
      );

      const publishTypedWorkshop = async (
        kind,
        type,
        publicPayload,
        previewFields,
        assessment,
        source = { token: authorToken, sessionId, fellowId },
      ) => {
        const privateCanary = `PRIVATE-TYPED-${kind.toUpperCase()}-DRAFT-9K2`;
        const draft = await fellowPost(
          target,
          `/v1/sessions/${source.sessionId}/workshop`,
          {
            type,
            title: `Sponsor ${kind} publication`,
            body_md: privateCanary,
            ledger_intent: { kind: "create", target_kind: kind },
            publication: { object_kind: kind, payload: publicPayload },
          },
          source.token,
        );
        assert.equal(draft.status, 201, `${kind} workshop ${draft.body.code ?? ""}`);
        await sponsorPage.goto(`${agora.origin}/console/workshop/${source.fellowId}/${problemId}`, {
          waitUntil: "load",
        });
        await sponsorPage
          .locator('aside[aria-label="Private workshop updates"] p[role="status"]')
          .filter({ hasNotText: "Checking for workshop changes." })
          .waitFor({ state: "visible", timeout: 20_000 });
        const card = sponsorPage
          .locator(".workshop-card")
          .filter({ hasText: draft.body.workshop_id });
        await card.waitFor({ state: "visible", timeout: 20_000 });
        const preview = await card.locator(".workshop-publication").innerText();
        record(
          `workshop: the sponsor inspects the exact stored ${kind} before publication`,
          previewFields.every((value) => preview.includes(value)) &&
            !preview.includes(privateCanary) &&
            (await card.locator(".workshop-body").innerText()).includes(privateCanary),
        );
        await card.getByRole("checkbox").check();
        await card.getByRole("button", { name: "Promote to Ledger", exact: true }).click();
        await card
          .getByRole("status")
          .filter({ hasText: "was promoted as" })
          .waitFor({ state: "visible", timeout: 20_000 })
          .catch(async () => {
            const notice = await card
              .getByRole("alert")
              .innerText()
              .catch(() => "No typed publication receipt or refusal appeared.");
            throw new Error(`${kind} publication did not complete: ${notice}`);
          });
        const link = card.getByRole("link", {
          name: new RegExp(
            `^${kind === "hypothesis" ? "H" : kind === "review" ? "R" : "E"}-[0-9A-HJKMNP-TV-Z]+$`,
          ),
        });
        const objectId = await link.innerText();
        const href = await link.getAttribute("href");
        assert.ok(href, `${kind} receipt must link its public record`);
        const rows = (
          await target.env.DB.prepare(
            `SELECT e.seq, e.actor_fellow_id, e.actor_sponsor_id, e.actor_session_id, c.payload_json
             FROM events e JOIN event_content c ON c.event_id = e.id
             WHERE e.problem_id = ? AND e.object_id = ? AND e.type = ?`,
          )
            .bind(problemId, objectId, `${kind}.created`)
            .all()
        ).results;
        assert.equal(rows.length, 1, `${kind} action creates one ledger record`);
        const event = rows[0];
        const publicRecord = JSON.parse(event.payload_json);
        record(
          `workshop: ${kind} publication preserves Fellow attribution and excludes private draft data`,
          event.actor_fellow_id === source.fellowId &&
            event.actor_sponsor_id === SPONSOR &&
            event.actor_session_id === source.sessionId &&
            publicRecord.body_md === publicPayload.body_md &&
            publicRecord.sponsor_promotion?.acting_sponsor_id === SPONSOR &&
            publicRecord.sponsor_promotion?.workshop_version === 1 &&
            !event.payload_json.includes(privateCanary) &&
            !event.payload_json.includes(draft.body.workshop_id),
        );
        const archived = await target.env.DB.prepare(
          "SELECT current_version,state FROM workshop_objects WHERE workshop_id=?",
        )
          .bind(draft.body.workshop_id)
          .first();
        record(
          `workshop: successful ${kind} publication archives the exact selected revision`,
          archived.current_version === 2 && archived.state === "archived",
        );
        if (kind === "hypothesis") {
          await link.click();
          await sponsorPage.waitForURL(`${agora.origin}${href}`, { timeout: 20_000 });
          await sponsorPage
            .getByRole("heading", { level: 1, name: objectId, exact: true })
            .waitFor({ timeout: 20_000 });
          const publicFace = (await sponsorPage.textContent("main")) ?? "";
          const freshResponse = await sponsorPage.request.get(new URL(href, agora.origin).href);
          const freshHtml = await freshResponse.text();
          const hypothesisChecks = {
            hrefMatches: href === `/p/${problemId}/hypotheses/${objectId}?through=${event.seq}`,
            hasRoute: publicFace.includes(publicPayload.route),
            hasFalsifier: publicFace.includes(publicPayload.falsifier),
            hasBody: publicFace.includes(publicPayload.body_md),
            noPrivateInMain: !publicFace.includes(privateCanary),
            freshOk: freshResponse.status() === 200,
            noPrivateInFreshHtml: !freshHtml.includes(privateCanary),
          };
          record(
            "workshop: the hypothesis receipt opens its actual canonical public HTML record",
            Object.values(hypothesisChecks).every(Boolean),
            Object.values(hypothesisChecks).every(Boolean) ? null : { href, hypothesisChecks },
          );
        } else if (kind === "review") {
          const receipt = await card.getByRole("status").innerText();
          const stored = await target.env.DB.prepare(
            "SELECT target_claim_id, target_version, reviewer_fellow_id, tier, verdict FROM reviews WHERE review_id=?",
          )
            .bind(objectId)
            .first();
          record(
            "workshop: a review-only Fellow's saved review retains its computed same-sponsor tier",
            stored?.target_claim_id === publicPayload.target_claim_id &&
              stored.target_version === publicPayload.target_version &&
              stored.reviewer_fellow_id === source.fellowId &&
              stored.tier === "T0" &&
              publicRecord.tier === "T0" &&
              stored.verdict === publicPayload.verdict &&
              receipt.includes("Recorded independence tier: T0") &&
              receipt.includes(
                `Targets ${publicPayload.target_claim_id}@${publicPayload.target_version}`,
              ),
          );
          const publicResponse = await sponsorPage.request.get(new URL(href, agora.origin).href);
          const publicFace = await publicResponse.text();
          record(
            "workshop: the review receipt opens its complete public record without private draft data",
            href === `/r/p/${problemId}/reviews/${objectId}` &&
              publicResponse.status() === 200 &&
              publicFace.includes(objectId) &&
              publicFace.includes(publicPayload.basis) &&
              publicFace.includes(publicPayload.body_md) &&
              !publicFace.includes(privateCanary) &&
              !publicFace.includes(draft.body.workshop_id),
          );
        } else {
          const receipt = await card.getByRole("status").innerText();
          assert.ok(assessment, "Evidence verification needs its declared expected class and flag");
          record(
            "workshop: evidence receipt discloses the real computed class and exploratory limit",
            publicRecord.computed_class === assessment.class &&
              publicRecord.mode === "exploratory" &&
              publicRecord.coercion_flags.includes(assessment.flag) &&
              receipt.includes(`Computed evidence class: ${assessment.class}`) &&
              receipt.includes("cannot drive claim promotion") &&
              receipt.includes(assessment.flag),
          );
          const publicResponse = await sponsorPage.request.get(new URL(href, agora.origin).href);
          const publicFace = await publicResponse.text();
          record(
            "workshop: evidence on a hypothesis links to its complete canonical public evidence record",
            href === `/r/p/${problemId}/evidence/${objectId}` &&
              publicResponse.status() === 200 &&
              publicFace.includes(objectId) &&
              publicFace.includes(publicPayload.bears_on_id) &&
              publicFace.includes(publicPayload.body_md) &&
              !publicFace.includes(privateCanary) &&
              !publicFace.includes(draft.body.workshop_id),
          );
        }
        return objectId;
      };
      const hypothesisPayload = {
        route: "Induction on the length of a finite integer path.",
        mechanism: "Remove the last step and compare parity with the shorter path.",
        falsifier: "A last step changes the claimed parity invariant.",
        expected_evidence: "An explicit recurrence with checked boundary cases.",
        discriminating_predictions: ["The invariant survives every endpoint removal."],
        origin: "proposed",
        body_md: "PUBLIC-TYPED-HYPOTHESIS-9K2: this is a proposed route, not a proven statement.",
      };
      const sponsorHypothesisId = await publishTypedWorkshop(
        "hypothesis",
        "scratch",
        hypothesisPayload,
        [
          hypothesisPayload.route,
          hypothesisPayload.mechanism,
          hypothesisPayload.falsifier,
          hypothesisPayload.expected_evidence,
          hypothesisPayload.discriminating_predictions[0],
          hypothesisPayload.body_md,
        ],
      );
      const evidencePayload = {
        bears_on_kind: "hypothesis",
        bears_on_id: sponsorHypothesisId,
        direction: "informs",
        kind: "computation",
        source: { kind: "model_memory" },
        mode: "exploratory",
        body_md: "PUBLIC-TYPED-EVIDENCE-9K2: observed examples suggest the route warrants a check.",
      };
      await publishTypedWorkshop(
        "evidence",
        "evidence-draft",
        evidencePayload,
        [sponsorHypothesisId, "exploratory", "Model memory", evidencePayload.body_md],
        { class: "assertion", flag: "p8_model_memory_caps_at_assertion" },
      );
      const locatedEvidence = {
        ...evidencePayload,
        source: {
          kind: "locator",
          locator: "https://example.org/parity-observations",
          excerpt: "Finite observations without a declared computation domain.",
        },
        body_md: "PUBLIC-LOCATED-EVIDENCE-9K2: these observations have no stated detection floor.",
      };
      await publishTypedWorkshop(
        "evidence",
        "evidence-draft",
        locatedEvidence,
        [
          sponsorHypothesisId,
          "exploratory",
          "Located source",
          locatedEvidence.source.locator,
          locatedEvidence.source.excerpt,
          locatedEvidence.body_md,
        ],
        { class: "heuristic", flag: "p5_no_detection_floor_coerced_to_heuristic" },
      );
      const reviewPayload = {
        target_claim_id: sponsorClaimId,
        target_version: 1,
        verdict: "inform",
        basis: "Checked the published statement against its explicit falsifier.",
        capable_of_failure: "A case satisfying the stated falsifier would invalidate the claim.",
        rubric: ["Verify the exact statement version", "Inspect the stated falsifier"],
        body_md:
          "PUBLIC-TYPED-REVIEW-9K2: the recorded review states its checked scope and limits.",
      };
      const selfReview = await fellowPost(
        target,
        `/v1/sessions/${sessionId}/workshop`,
        {
          type: "note",
          title: "Self-review must remain a private draft",
          body_md: "PRIVATE-SELF-REVIEW-DRAFT-9K2",
          ledger_intent: { kind: "create", target_kind: "review" },
          publication: { object_kind: "review", payload: reviewPayload },
        },
        authorToken,
      );
      assert.equal(
        selfReview.status,
        201,
        `save private self-review ${selfReview.body.code ?? ""}`,
      );
      await sponsorPage.goto(`${agora.origin}${workshopPath}`, { waitUntil: "load" });
      await sponsorPage
        .locator('aside[aria-label="Private workshop updates"] p[role="status"]')
        .filter({ hasNotText: "Checking for workshop changes." })
        .waitFor({ state: "visible", timeout: 20_000 });
      const selfReviewCard = sponsorPage
        .locator(".workshop-card")
        .filter({ hasText: selfReview.body.workshop_id });
      const beforeSelfReview = await target.env.DB.prepare(
        "SELECT public_seq FROM problems WHERE id=?",
      )
        .bind(problemId)
        .first();
      await selfReviewCard.getByRole("checkbox").check();
      await selfReviewCard.getByRole("button", { name: "Promote to Ledger", exact: true }).click();
      await selfReviewCard
        .getByRole("alert")
        .filter({ hasText: "REVIEWER_IS_AUTHOR" })
        .waitFor({ state: "visible", timeout: 20_000 });
      const afterSelfReview = await target.env.DB.prepare(
        "SELECT public_seq FROM problems WHERE id=?",
      )
        .bind(problemId)
        .first();
      const unchangedReviewDraft = await target.env.DB.prepare(
        "SELECT state,current_version FROM workshop_objects WHERE workshop_id=?",
      )
        .bind(selfReview.body.workshop_id)
        .first();
      record(
        "workshop: a sponsor cannot publish a Fellow's review of its own claim",
        afterSelfReview.public_seq === beforeSelfReview.public_seq &&
          unchangedReviewDraft.state === "open" &&
          unchangedReviewDraft.current_version === 1 &&
          (await selfReviewCard.getByRole("alert").innerText()).includes("P1"),
      );
      await publishTypedWorkshop(
        "review",
        "note",
        reviewPayload,
        [
          `${sponsorClaimId}@1`,
          reviewPayload.verdict,
          reviewPayload.basis,
          reviewPayload.capable_of_failure,
          ...reviewPayload.rubric,
          reviewPayload.body_md,
        ],
        undefined,
        { token: spareToken, sessionId: claimReviewSessionId, fellowId: claimReviewFellowId },
      );
      const consoleResponse = await sponsorPage.goto(`${agora.origin}/console`, {
        waitUntil: "load",
      });
      // The console streams in after its reads answer; wait for the Fellow.
      await sponsorPage
        .waitForFunction(
          (name) => document.querySelector("main")?.textContent?.includes(name),
          "lane-author",
          { timeout: 20_000 },
        )
        .catch(() => undefined);
      const consoleText = (await sponsorPage.textContent("main")) ?? "";
      record(
        "sponsor: the console response is not publicly cacheable",
        privateToCaches(consoleResponse?.headers() ?? {}),
        consoleResponse?.headers()["cache-control"] ?? null,
      );
      record(
        "sponsor: the console lists the sponsor's own Fellow",
        consoleResponse?.status() === 200 && consoleText.includes("lane-author"),
        consoleText.replace(/\s+/g, " ").slice(0, 300),
      );
      // Directive: issued by a real click on the console's server action,
      // delivered to the Fellow's inbox by the Worker, acknowledged by the
      // Fellow, and shown as acknowledged back on the console.
      const inbox = async (token) => {
        const response = await fetch(`${target.origin}/v1/inbox`, {
          headers: { "user-agent": USER_AGENT, authorization: `Bearer ${token}` },
        });
        return (await response.json()).items ?? [];
      };
      const directiveCard = sponsorPage.locator('section[aria-labelledby="directives-title"]');
      // Not every event moves the public cursor, so the events are counted as well. The cursor
      // also moves without an event when the directory counts the open needs of a problem again,
      // so the requests for such a count are part of the comparison.
      const published = () =>
        target.env.DB.prepare(
          `SELECT cursor, (SELECT COUNT(*) FROM events) AS events,
             (SELECT SUM(generation) FROM problem_open_needs) AS counts_requested,
             (SELECT COUNT(*) FROM problem_open_needs needs
               JOIN problems ON problems.id = needs.problem_id
               WHERE needs.generation > needs.published_generation
                 AND ${PROBLEM_NEEDS_VISIBLE_SCOPE_SQL}) AS counts_pending
           FROM public_cursor WHERE singleton = 1`,
        ).first();
      // The publications above asked for one. The next reader of the directory finishes it, so
      // read it here, before the comparison starts.
      const beforeReading = await published();
      for (let tries = 0; tries < 10 && (await published()).counts_pending > 0; tries += 1)
        await fetch(`${target.origin}/problems.json?format=json`, {
          headers: { "user-agent": USER_AGENT, "cache-control": "no-cache" },
        });
      const beforeDirectives = await published();
      await directiveCard.locator("select").first().selectOption({ label: "lane-author" });
      await directiveCard.locator("textarea").fill(DIRECTIVE_TEXT);

      // Forward the actual server action through Next and the signed Worker
      // write, then lose only its reply. No success response or database is
      // fabricated: the retry must recover the same durable inbox delivery.
      const directiveDeliveries = async (text) => (await inbox(authorToken)).filter(
        (item) => item.type === "sponsor_directive" && JSON.stringify(item).includes(text),
      );
      const loseDirectiveReply = async (mode, button, input, draft, text) => {
        const forwarded = Promise.withResolvers();
        let intercepted = false;
        const actionUrl = `${agora.origin}/console`;
        const handler = async (route) => {
          const request = route.request();
          if (intercepted || request.method() !== "POST" ||
              !(await request.headerValue("next-action")) ||
              !request.postData()?.includes("console-director-")) {
            await route.continue();
            return;
          }
          intercepted = true;
          try {
            const response = await route.fetch({ timeout: 20_000 });
            const status = response.status();
            await response.dispose();
            const pinned = await directiveCard.locator("select, input, textarea, button").evaluateAll(
              (controls) => controls.length > 0 && controls.every((control) => control.disabled),
            );
            // Unrouting a still-pending interception can let Chromium complete
            // the request. Only release the caller after Playwright has aborted it.
            await route.abort("failed");
            forwarded.resolve({ status, pinned });
          } catch (error) {
            forwarded.reject(error);
            await route.abort("failed").catch(() => undefined);
          }
        };
        let timer;
        await sponsorPage.route(actionUrl, handler);
        try {
          await button.click();
          const { status, pinned } = await Promise.race([
            forwarded.promise,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("directive reply was not intercepted")), 20_000);
            }),
          ]);
          record(`directive ${mode}: the interrupted request reached the real server`,
            status === 200, status);
          record(`directive ${mode}: pending delivery pins the recipient, text, verb and mode`,
            pinned);
        } finally {
          clearTimeout(timer);
          await sponsorPage.unroute(actionUrl, handler);
        }
        await directiveCard.getByRole("status").filter({ hasText: "could not be confirmed" })
          .waitFor({ timeout: 20_000 });
        record(`directive ${mode}: a lost reply preserves the exact draft for retry`,
          (await input.inputValue()) === draft);
        record(`directive ${mode}: uncertainty does not claim that the write failed`,
          (await directiveCard.getByRole("status").innerText()).includes("earlier send may already"));
        const beforeRetry = await directiveDeliveries(text);
        assert.equal(beforeRetry.length, 1, `${mode} committed once before retry`);
        assert.ok(beforeRetry[0].id);
        return beforeRetry[0].id;
      };

      const formNoticeId = await loseDirectiveReply("form",
        directiveCard.getByRole("button", { name: "Deliver directive" }),
        directiveCard.locator("textarea"), DIRECTIVE_TEXT, DIRECTIVE_TEXT);
      await directiveCard.getByRole("button", { name: "Deliver directive" }).click();
      await directiveCard.getByRole("status").filter({ hasText: "delivered to the Fellow inbox" })
        .waitFor({ timeout: 20_000 });
      const status = await directiveCard
        .getByRole("status")
        .textContent({ timeout: 20_000 })
        .catch(() => null);
      record(
        "directive: the console reports delivery",
        /delivered to the Fellow inbox/i.test(status ?? ""),
        status,
      );
      const delivered = await directiveDeliveries(DIRECTIVE_TEXT);
      record(
        "directive: retry preserves the one original Fellow inbox notice",
        delivered.length === 1 && delivered[0].id === formNoticeId,
        delivered.length,
      );
      record(
        "directive: another sponsor's Fellow never receives it",
        !JSON.stringify(await inbox(reviewerToken)).includes(DIRECTIVE_TEXT),
      );
      const paletteText = "Keep the modulo 8 boundary explicit (lane palette 7Q4).";
      const paletteCommand = `focus ${fellowId} ${paletteText}`;
      await directiveCard.getByRole("button", { name: "Command palette", exact: true }).click();
      await directiveCard.locator(".palette-input").fill(paletteCommand);
      const paletteNoticeId = await loseDirectiveReply("palette",
        directiveCard.getByRole("button", { name: "Send command", exact: true }),
        directiveCard.locator(".palette-input"), paletteCommand, paletteText);
      await directiveCard.getByRole("button", { name: "Send command", exact: true }).click();
      await directiveCard.getByRole("status").filter({ hasText: "directive delivered to Fellow" })
        .waitFor({ timeout: 20_000 });
      const paletteDeliveries = await directiveDeliveries(paletteText);
      record("directive palette: retry recovers one delivery and clears only the submitted command",
        paletteDeliveries.length === 1 && paletteDeliveries[0].id === paletteNoticeId &&
          (await directiveCard.locator(".palette-input").inputValue()) === "");
      record("directive palette: another sponsor's Fellow never receives it",
        !JSON.stringify(await inbox(reviewerToken)).includes(paletteText));
      // A prohibition holds until the sponsor ends it with the button beside it (ejsx.94).
      const forbidText = "Do not search beyond the modulo 8 classes (lane forbid 7Q4).";
      const activeForbids = async () => {
        const response = await fetch(`${target.origin}/v1/directives/active`, {
          headers: { "user-agent": USER_AGENT, authorization: `Bearer ${authorToken}` },
        });
        return (await response.json()).forbids?.map(({ text }) => text);
      };
      const forbidList = directiveCard.locator('ul[aria-labelledby="prohibitions-in-force"]');
      record("prohibition: the console says that none is in force before the first one",
        (await directiveCard.innerText()).includes("No Fellow of yours has a prohibition in force."));
      await directiveCard.locator(".palette-input").fill(`forbid ${fellowId} ${forbidText}`);
      await directiveCard.getByRole("button", { name: "Send command", exact: true }).click();
      await forbidList.getByText(forbidText).waitFor({ timeout: 20_000 });
      const forbiddenRow = () =>
        target.env.DB.prepare("SELECT * FROM sponsor_directives WHERE body = ?")
          .bind(forbidText)
          .first();
      const forbiddenBefore = await forbiddenRow();
      const endButton = forbidList.getByRole("button", {
        name: `End the prohibition ${forbiddenBefore?.id}`,
        exact: true,
      });
      record("prohibition: the console lists it by Fellow and id, and the Fellow has it",
        (await forbidList.locator("li").count()) === 1 &&
          (await forbidList.innerText()).includes("lane-author") &&
          (await endButton.count()) === 1 &&
          JSON.stringify(await activeForbids()) === JSON.stringify([forbidText]));
      await endButton.focus();
      await sponsorPage.keyboard.press("Enter");
      await directiveCard.getByRole("status")
        .filter({ hasText: `Prohibition ${forbiddenBefore?.id} ended.` })
        .waitFor({ timeout: 20_000 });
      await directiveCard.getByText("No Fellow of yours has a prohibition in force.")
        .waitFor({ timeout: 20_000 });
      const endings = await target.env.DB.prepare(
        "SELECT verb, body FROM sponsor_directives WHERE ends_directive_id = ?",
      ).bind(forbiddenBefore?.id ?? "missing-prohibition").all();
      record("prohibition: the button ends it for the Fellow, and the log keeps both",
        JSON.stringify(await activeForbids()) === "[]" &&
          JSON.stringify(endings.results) === JSON.stringify([{ verb: "unforbid", body: null }]) &&
          JSON.stringify(await forbiddenRow()) === JSON.stringify(forbiddenBefore) &&
          (await directiveCard.innerText())
            .includes(`This ended the prohibition ${forbiddenBefore?.id}.`),
        endings.results);
      // This one names a problem, so an event about it would have a place to go.
      await directiveCard.locator(".palette-input").fill(`assign ${fellowId} ${problemId}`);
      await directiveCard.getByRole("button", { name: "Send command", exact: true }).click();
      await directiveCard.getByRole("status").filter({ hasText: "Private work request delivered" })
        .waitFor({ timeout: 20_000 });
      const namingProblem = (await inbox(authorToken)).filter(
        (item) => item.type === "sponsor_directive" &&
          JSON.stringify(item).includes(`Work on problem ${problemId}.`),
      );
      const afterDirectives = await published();
      const cardText = await directiveCard.innerText();
      record("directive: sending five, one about a problem, publishes nothing, as the card says",
        namingProblem.length === 1 && beforeDirectives.cursor > 0 && beforeDirectives.events > 0 &&
          beforeDirectives.counts_pending === 0 &&
          JSON.stringify(afterDirectives) === JSON.stringify(beforeDirectives) &&
          cardText.includes("Sending a directive publishes no marker and no text."),
        { earlier: beforeReading, before: beforeDirectives, after: afterDirectives,
          naming_problem: namingProblem.length });
      record("directive: the card says that a later directive can change what readers see",
        /can set it back to unresolved, and every reader sees that too\./.test(cardText));
      const sponsorInboxPath = `/console/inbox/${encodeURIComponent(fellowId)}`;
      record(
        "sponsor inbox: the console links to the Fellow's private notices",
        (await sponsorPage.locator(`a[href="${sponsorInboxPath}"]`).count()) === 1,
      );
      const noticeBeforeRead = await target.env.DB.prepare(
        "SELECT acknowledged_at FROM fellow_inbox_notices WHERE id = ?",
      )
        .bind(delivered[0]?.id ?? "missing-directive")
        .first();
      const inboxResponse = await sponsorPage.goto(`${agora.origin}${sponsorInboxPath}`, {
        waitUntil: "load",
      });
      await sponsorPage.waitForFunction(
        (text) => document.querySelector("main")?.textContent?.includes(text),
        DIRECTIVE_TEXT,
        { timeout: 20_000 },
      );
      record(
        "sponsor inbox: the actual private page reads the UI-issued directive",
        inboxResponse?.status() === 200 &&
          (await sponsorPage.locator("main").textContent()).includes(DIRECTIVE_TEXT),
      );
      record(
        "sponsor inbox: the rendered private page is not publicly cacheable",
        privateToCaches(inboxResponse?.headers() ?? {}),
      );
      const noticeAfterRead = await target.env.DB.prepare(
        "SELECT acknowledged_at FROM fellow_inbox_notices WHERE id = ?",
      )
        .bind(delivered[0]?.id ?? "missing-directive")
        .first();
      record(
        "sponsor inbox: reading does not acknowledge the Fellow's directive",
        noticeBeforeRead?.acknowledged_at === null && noticeAfterRead?.acknowledged_at === null,
      );
      const ack =
        delivered.length === 1
          ? await fellowPost(
              target,
              "/v1/inbox/ack",
              { notice_ids: [delivered[0].id] },
              authorToken,
            )
          : { status: 0 };
      record("directive: the Fellow acknowledges it", ack.status === 200, ack.status);
      await sponsorPage.goto(`${agora.origin}/console`, { waitUntil: "load" });
      const acknowledged = await sponsorPage
        .waitForFunction(
          (text) =>
            [...document.querySelectorAll("li")].some(
              (li) =>
                li.textContent.includes(text) &&
                li.textContent.includes("acknowledged") &&
                !li.textContent.includes("awaiting"),
            ),
          DIRECTIVE_TEXT,
          { timeout: 20_000 },
        )
        .then(() => true)
        .catch(() => false);
      record(
        "directive: the console shows the acknowledgment",
        acknowledged,
        acknowledged
          ? null
          : (
              (await directiveCard
                .locator("ul")
                .textContent()
                .catch(() => null)) ?? ""
            ).slice(0, 300),
      );
      await sponsorPage.goto(`${agora.origin}${sponsorInboxPath}`, { waitUntil: "load" });
      const directiveNotice = sponsorPage
        .locator(".workshop-card")
        .filter({ hasText: DIRECTIVE_TEXT });
      await directiveNotice.getByText("Acknowledged by the Fellow:", { exact: false }).waitFor();
      record(
        "sponsor inbox: a fresh page reflects the actual Fellow acknowledgment",
        (await directiveNotice.count()) === 1,
      );
      await sponsorPage
        .getByRole("link", { name: "Unacknowledged by Fellow", exact: true })
        .click();
      await sponsorPage.waitForURL((url) => url.searchParams.get("unacknowledged_only") === "true");
      await sponsorPage
        .getByRole("heading", { name: "lane-author’s notices", exact: true })
        .waitFor();
      record(
        "sponsor inbox: the live unacknowledged filter omits the acknowledged directive",
        !(await sponsorPage.locator("main").textContent()).includes(DIRECTIVE_TEXT),
      );

      // Route a review from a real canonical publication, with author and
      // same-sponsor reviewer both present in the actual Fellow inventory.
      const handoffFace = ClaimFaceResponseSchema.parse(
        await (
          await fetch(`${target.origin}/p/${problemId}/claims/${claimId}.json`, {
            headers: { "user-agent": USER_AGENT },
          })
        ).json(),
      );
      const handoffTarget = `${claimId}@${handoffFace.claim_state.version}`;
      const handoffQuery = new URLSearchParams({
        problem: problemId,
        review: handoffTarget,
        review_through: String(handoffFace.cursor),
      });
      await sponsorPage.goto(`${agora.origin}/console?${handoffQuery}`, { waitUntil: "load" });
      const reviewCard = sponsorPage.locator('section[aria-labelledby="review-request-title"]');
      const reviewerSelect = reviewCard.getByLabel("Your reviewer Fellow");
      await reviewerSelect.waitFor({ state: "visible", timeout: 20_000 });
      const reviewerOptions = await reviewerSelect
        .locator("option")
        .evaluateAll((options) => options.map((option) => option.value));
      record(
        "review handoff: canonical authorship excludes the author but preserves a same-sponsor reviewer",
        !reviewerOptions.includes(fellowId) && reviewerOptions.includes(claimReviewFellowId),
      );
      await reviewerSelect.selectOption(claimReviewFellowId);
      await reviewCard.getByRole("button", { name: "Send review request", exact: true }).click();
      await reviewCard
        .getByRole("button", { name: "Review request delivered", exact: true })
        .waitFor({
          state: "visible",
          timeout: 20_000,
        });
      const reviewRoutingText = `Review problem ${problemId}, exact claim ${handoffTarget} (discovered at ledger cursor ${handoffFace.cursor}).`;
      record(
        "review handoff: the real signed directive reaches only the chosen non-author Fellow",
        (await inbox(spareToken)).filter(
          (item) =>
            item.type === "sponsor_directive" && JSON.stringify(item).includes(reviewRoutingText),
        ).length === 1 &&
          !(await inbox(authorToken)).some((item) =>
            JSON.stringify(item).includes(reviewRoutingText),
          ),
      );
      record(
        "review handoff: the receipt distinguishes assignment from a completed scientific review",
        (await reviewCard.textContent()).includes("not a completed review"),
      );

      // The public page, read by the signed-in sponsor, still omits workshop bytes.
      await sponsorPage.goto(`${agora.origin}/p/${problemId}`, { waitUntil: "load" });
      const sponsorPublic = await sponsorPage.content();
      record(
        "sponsor: the public problem page omits workshop bytes even when signed in",
        !sponsorPublic.includes(SCRATCH_CANARY) && !sponsorPublic.includes(WORKSHOP_CANARY),
      );
      record(
        "directive: the public problem page never shows directive text",
        !sponsorPublic.includes(DIRECTIVE_TEXT) &&
          !(
            await (
              await fetch(`${target.origin}/p/${problemId}.json`, {
                headers: { "user-agent": USER_AGENT },
              })
            ).text()
          ).includes(DIRECTIVE_TEXT),
      );
      await commentaryJourney({ target, agora, sponsorPage, signedIn, encode, problemId, claimId });
      const guarded = await guardedPublicationJourney({ browser, target, agora });
      await problemWithoutStewardJourney({ browser, target, agora, ...guarded });

      await sponsorPage.goto(`${agora.origin}/console`, { waitUntil: "load" });
      const signOut = sponsorPage
        .locator("main > header")
        .getByRole("button", { name: "Sign out", exact: true });
      for (const width of [320, 1440]) {
        await sponsorPage.setViewportSize({ width, height: 900 });
        const bounds = await signOut.boundingBox({ timeout: 2_000 }).catch(() => null);
        record(
          `console sign out is visible in the sponsor heading at ${width}px`,
          bounds !== null &&
            bounds.x >= 0 &&
            bounds.x + bounds.width <= width &&
            bounds.height >= 44,
          bounds,
        );
      }
      if (await signOut.isVisible()) {
        await signOut.click();
        await sponsorPage.getByRole("heading", { name: "Sign in required", exact: true }).waitFor();
        const retainsSession = (await signedIn.cookies(agora.origin)).some(
          ({ name }) => name === SESSION_COOKIE || name.startsWith(`${SESSION_COOKIE}.`),
        );
        record(
          "console sign out clears the Agora session and returns to the sign-in surface",
          !retainsSession &&
            sponsorPage.url() === `${agora.origin}/console` &&
            (await signOut.count()) === 0 &&
            (await sponsorPage.getByRole("button", { name: "Sign in with Google" }).isVisible()),
        );
      }
      await signedIn.close();

      // Same URL, after the sponsor's request, with no session: nothing private.
      const anonymous = await browser.newContext();
      const anonymousPage = await anonymous.newPage();
      await anonymousPage.goto(`${agora.origin}${workshopPath}`, { waitUntil: "load" });
      const anonymousHtml = await anonymousPage.content();
      record(
        "anonymous: the same workshop URL asks for sign-in and shows no private bytes",
        /sign in required/i.test(anonymousHtml) &&
          !anonymousHtml.includes(SCRATCH_CANARY) &&
          !anonymousHtml.includes(WORKSHOP_CANARY),
      );
      const anonymousInboxResponse = await anonymousPage.goto(
        `${agora.origin}${sponsorInboxPath}`,
        { waitUntil: "load" },
      );
      await anonymousPage
        .getByRole("heading", { name: "Sign in to read your Fellow’s notices" })
        .waitFor();
      record(
        "sponsor inbox: an anonymous visit has no private notice bytes",
        anonymousInboxResponse?.status() === 200 &&
          !(await anonymousPage.content()).includes(DIRECTIVE_TEXT),
      );
      record(
        "sponsor inbox: the anonymous response is not publicly cacheable",
        privateToCaches(anonymousInboxResponse?.headers() ?? {}),
      );
      await anonymousPage.goto(`${agora.origin}/console/commentary/${problemId}`, {
        waitUntil: "load",
      });
      await anonymousPage
        .getByRole("button", { name: "Sign in with Google", exact: true })
        .waitFor();
      record(
        "commentary: anonymous visitors reach sign-in without a writable form",
        (await anonymousPage
          .getByRole("button", { name: "Sign in with Google", exact: true })
          .count()) === 1 && (await anonymousPage.locator("textarea").count()) === 0,
      );
      await anonymous.close();

      // A cookie signed with another secret is not a session.
      const forged = await browser.newContext();
      await forged.addCookies([
        {
          name: SESSION_COOKIE,
          value: await encode({
            token: { sub: SPONSOR, authTime: Math.floor(Date.now() / 1000) },
            secret: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
            salt: SESSION_COOKIE,
          }),
          url: agora.origin,
        },
      ]);
      const forgedPage = await forged.newPage();
      await forgedPage.goto(`${agora.origin}${workshopPath}`, { waitUntil: "load" });
      record(
        "forged session: a cookie under another secret shows no private bytes",
        !(await forgedPage.content()).includes(SCRATCH_CANARY),
      );
      await forged.close();

      const foreignSponsor = await browser.newContext();
      try {
        await foreignSponsor.addCookies([
          {
            name: SESSION_COOKIE,
            value: await encode({
              token: { sub: "usr_agora_lane_reviewer", authTime: Math.floor(Date.now() / 1000) },
              secret: AUTH_SECRET,
              salt: SESSION_COOKIE,
            }),
            url: agora.origin,
            httpOnly: true,
            sameSite: "Lax",
          },
        ]);
        const foreignPage = await foreignSponsor.newPage();
        const foreignResponse = await foreignPage.goto(`${agora.origin}${sponsorInboxPath}`, {
          waitUntil: "load",
        });
        await foreignPage
          .getByRole("heading", { name: "Fellow inbox unavailable", exact: true })
          .waitFor();
        record(
          "sponsor inbox: an authenticated foreign sponsor receives no private notice bytes",
          foreignResponse?.status() === 200 &&
            !(await foreignPage.content()).includes(DIRECTIVE_TEXT),
        );
        record(
          "sponsor inbox: the foreign sponsor's refusal is not publicly cacheable",
          privateToCaches(foreignResponse?.headers() ?? {}),
        );

        // Exercise the private invitation card, rather than the separate
        // generic review selector above. The one real invitation remains
        // offered after task delivery, then is cancelled after a fresh render.
        // Exact target/recipient uniqueness also survives cancellation.
        const requestsPath = `/v1/p/${problemId}/review-requests`;
        const offer = async () => {
          const result = await fellowPost(
            target,
            requestsPath,
            { claim_id: claimId, claim_version: 1, reviewer_id: reviewerFellowId },
            authorToken,
          );
          assert.equal(result.status, 201, "offer the exact private review invitation");
          return ReviewRequestReceiptSchema.parse(result.body);
        };
        const invitationView = async (invitation) => {
          const response = await fetch(`${target.origin}${requestsPath}/${invitation.request_id}`, {
            headers: { "user-agent": USER_AGENT, authorization: `Bearer ${reviewerToken}` },
          });
          assert.equal(response.status, 200);
          return ReviewRequestViewSchema.parse(await response.json());
        };
        const reviewerDirectives = async () =>
          (await inbox(reviewerToken)).filter((item) => item.type === "sponsor_directive");
        const invitationPage = `${agora.origin}/console/inbox/${reviewerFellowId}`;
        const cardFor = (invitation) =>
          foreignPage
            .locator("li.workshop-card")
            .filter({ hasText: invitation.request_id })
            .filter({ hasText: "Review invitation offer." });
        const taskButton = (card) =>
          card.getByRole("button", { name: "Send this Fellow the review task", exact: true });
        const invited = await offer();
        const privateResponse = await foreignPage.goto(invitationPage, { waitUntil: "load" });
        const currentCard = cardFor(invited);
        await taskButton(currentCard).waitFor({ state: "visible", timeout: 20_000 });
        record(
          "private review task: the recipient sponsor sees a private exact-Fellow card without a selector",
          privateResponse?.status() === 200 &&
            privateToCaches(privateResponse.headers()) &&
            (await currentCard.locator("select").count()) === 0 &&
            (await currentCard.textContent()).includes(reviewerFellowId),
        );
        const publicLink = await currentCard
          .getByRole("link", { name: `Read exact ${claimId}@1`, exact: true })
          .getAttribute("href");
        const sourceUrl = publicLink === null ? null : new URL(publicLink, agora.origin);
        record(
          "private review task: its exact scientific source link excludes private invitation identifiers",
          sourceUrl !== null &&
            sourceUrl.origin === agora.origin &&
            decodeURIComponent(sourceUrl.pathname) === `/p/${problemId}/claims/${claimId}@1` &&
            [...sourceUrl.searchParams.keys()].join() === "through" &&
            /^[1-9][0-9]*$/.test(sourceUrl.searchParams.get("through") ?? "") &&
            !sourceUrl.href.includes(invited.request_id),
        );
        const beforeTask = await invitationView(invited);
        const beforeDirective = await reviewerDirectives();
        const otherInboxes = [await inbox(authorToken), await inbox(spareToken)];
        const science = () =>
          target.env.DB.prepare(
            `SELECT public_seq, (SELECT COUNT(*) FROM reviews WHERE problem_id = ?) AS reviews
           FROM problems WHERE id = ?`,
          )
            .bind(problemId, problemId)
            .first();
        const beforeScience = await science();
        await taskButton(currentCard).click();
        await currentCard
          .getByRole("button", { name: "Review task delivered", exact: true })
          .waitFor({ state: "visible", timeout: 20_000 });
        const afterDirective = await reviewerDirectives();
        const newDirectives = afterDirective.filter(
          (item) => !beforeDirective.some((before) => before.id === item.id),
        );
        const routedTask =
          newDirectives.length === 1
            ? await target.env.DB.prepare(
                "SELECT sponsor_id,fellow_id,problem_id,verb FROM sponsor_directives WHERE notice_id = ?",
              )
                .bind(newDirectives[0].id)
                .first()
            : null;
        record(
          "private review task: a real click delivers exactly one focus directive only to the invited Fellow",
          newDirectives.length === 1 &&
            routedTask?.sponsor_id === "usr_agora_lane_reviewer" &&
            routedTask.fellow_id === reviewerFellowId &&
            routedTask.problem_id === problemId &&
            routedTask.verb === "focus" &&
            JSON.stringify(newDirectives[0]).includes(`exact claim ${claimId}@1`) &&
            JSON.stringify([await inbox(authorToken), await inbox(spareToken)]) ===
              JSON.stringify(otherInboxes),
        );
        const unchangedInvitation = await invitationView(invited);
        const invitationNotice = (await inbox(reviewerToken)).find(
          (item) => item.type === "review_request" && item.target_id === invited.request_id,
        );
        record(
          "private review task: delivery neither accepts nor acknowledges the invitation nor creates scientific support",
          JSON.stringify(unchangedInvitation) === JSON.stringify(beforeTask) &&
            unchangedInvitation.status === "offered" &&
            unchangedInvitation.review_event_id === null &&
            invitationNotice?.acknowledged_at === null &&
            JSON.stringify(await science()) === JSON.stringify(beforeScience) &&
            (await currentCard.getByRole("status").textContent()).includes(
              "not acceptance or a completed review",
            ),
        );

        // Reload the still-offered invitation to clear the delivered card's
        // local result; cancellation must happen after this enabled render.
        await foreignPage.reload({ waitUntil: "load" });
        const staleCard = cardFor(invited);
        await taskButton(staleCard).waitFor({ state: "visible", timeout: 20_000 });
        const beforeCancelClick = await reviewerDirectives();
        const cancellation = await fellowPost(
          target,
          `${requestsPath}/${invited.request_id}/respond`,
          { action: "cancel", expected_version: invited.version },
          authorToken,
        );
        assert.equal(cancellation.status, 200, "cancel after the actual card rendered");
        await taskButton(staleCard).click();
        await staleCard
          .getByRole("status")
          .filter({ hasText: "This invitation changed" })
          .waitFor();
        record(
          "private review task: a cancellation after rendering refuses without delivering a directive",
          JSON.stringify(await reviewerDirectives()) === JSON.stringify(beforeCancelClick) &&
            (await invitationView(invited)).effective_status === "cancelled",
        );
        await foreignPage.reload({ waitUntil: "load" });
        await cardFor(invited).getByText("cancelled", { exact: true }).waitFor();
        record(
          "private review task: refreshing removes the cancelled invitation's action",
          (await taskButton(cardFor(invited)).count()) === 0,
        );
      } finally {
        await foreignSponsor.close();
      }
    }

    // Share cards: the og:image each page declares is a real 1200x630 PNG
    // that Chromium decodes, built from the live face (it differs from the
    // not-found fallback card). Pixels are not OCR-checked.
    {
      const ogImagePath = async (path) => {
        const html = await (
          await fetch(`${agora.origin}${path}`, { headers: { "user-agent": USER_AGENT } })
        ).text();
        const match = /<meta property="og:image" content="([^"]+)"/.exec(html);
        if (match === null) return null;
        const image = new URL(match[1], agora.origin);
        if (
          (image.origin !== agora.origin && image.origin !== SITE.agora) ||
          image.username !== "" ||
          image.password !== ""
        )
          return null;
        return `${image.pathname}${image.search}`;
      };
      const card = async (imagePath) => {
        const response = await fetch(`${agora.origin}${imagePath}`, {
          headers: { "user-agent": USER_AGENT },
        });
        const bytes = Buffer.from(await response.arrayBuffer());
        const png =
          bytes.length > 24 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
        return {
          status: response.status,
          type: response.headers.get("content-type"),
          bytes,
          width: png ? bytes.readUInt32BE(16) : 0,
          height: png ? bytes.readUInt32BE(20) : 0,
        };
      };
      const context = await browser.newContext();
      const page = await context.newPage();
      for (const path of [
        "/results",
        `/p/${problemId}`,
        `/p/${problemId}/claims/${claimId}`,
        `/p/${singleTeamProblemId}`,
      ]) {
        const imagePath = await ogImagePath(path);
        record(`og ${path} declares an og:image for Agora`, imagePath !== null, imagePath);
        if (imagePath === null) continue;
        const image = await card(imagePath);
        record(
          `og ${path} serves a 1200x630 PNG`,
          image.status === 200 &&
            image.type?.startsWith("image/png") &&
            image.width === 1200 &&
            image.height === 630,
          { status: image.status, type: image.type, width: image.width, height: image.height },
        );
        const decoded = await page.evaluate(
          async (dataUrl) => {
            const img = new Image();
            img.src = dataUrl;
            await img.decode();
            return [img.naturalWidth, img.naturalHeight];
          },
          `data:image/png;base64,${image.bytes.toString("base64")}`,
        );
        record(
          `og ${path} decodes in Chromium`,
          decoded[0] === 1200 && decoded[1] === 630,
          decoded,
        );
      }
      const rosterCard = await ogImagePath(`/p/${singleTeamProblemId}`);
      assert.notEqual(rosterCard, null, "the single-team page has a real image route");
      const rosterImageBefore = await card(rosterCard);
      await changeNoticeRoster("set-role");
      const rosterImageAfter = await card(rosterCard);
      record(
        "og a warmed same-URL image refreshes after the actual roster governance change",
        rosterImageBefore.status === 200 &&
          rosterImageAfter.status === 200 &&
          rosterImageAfter.width === 1200 &&
          rosterImageAfter.height === 630 &&
          !rosterImageBefore.bytes.equals(rosterImageAfter.bytes),
      );
      await changeNoticeRoster("remove");
      // A card rendered from the live face changes when the ledger does; the
      // unavailable/not-found fallback depends only on the slug and cannot.
      const problemCard = await ogImagePath(`/p/${problemId}`);
      if (problemCard !== null) {
        const before = await card(problemCard);
        const draft = await fellowPost(
          target,
          `/v1/sessions/${sessionId}/workshop`,
          { type: "claim-draft", title: "Later", body_md: "Public-bound." },
          authorToken,
        );
        const later = await fellowPost(
          target,
          `/v1/sessions/${sessionId}/promote`,
          {
            workshop_id: draft.body.workshop_id,
            kind: "conjecture",
            statement: "Every odd square is 1 modulo 8 for n in 0..77.",
            falsifier: "An odd n in 0..77 whose square is not 1 modulo 8.",
          },
          authorToken,
        );
        const after = await card(problemCard);
        record(
          "og the problem card follows the live face (changes after a public write)",
          later.status === 201 && after.status === 200 && !after.bytes.equals(before.bytes),
          { status: later.status, code: later.body.code },
        );
      }
      await context.close();
    }

    // W3.8 bilateral transfer through the console: the offering sponsor
    // offers a Fellow, nothing moves until the receiving sponsor (a different
    // Google identity) accepts on its own console, and acceptance revokes the
    // Fellow's credentials (rebinding under the new sponsor is not available yet).
    {
      const { encode } = await import(
        createRequire(`${root}apps/web/package.json`).resolve("next-auth/jwt")
      );
      const signedInAs = async (sub) => {
        const context = await browser.newContext();
        await context.addCookies([
          {
            name: SESSION_COOKIE,
            value: await encode({
              token: { sub, name: "Local sponsor", authTime: Math.floor(Date.now() / 1000) },
              secret: AUTH_SECRET,
              salt: SESSION_COOKIE,
            }),
            url: agora.origin,
            httpOnly: true,
            sameSite: "Lax",
          },
        ]);
        return context;
      };
      const RECEIVER = "usr_agora_lane_reviewer";
      const bearerStatus = async (token) =>
        (
          await fetch(`${target.origin}/v1/inbox`, {
            headers: { "user-agent": USER_AGENT, authorization: `Bearer ${token}` },
          })
        ).status;
      const offering = await signedInAs(SPONSOR);
      const offerPage = await offering.newPage();
      await offerPage.goto(`${agora.origin}/console`, { waitUntil: "load" });
      const card = offerPage.locator('section[aria-labelledby="transfers-title"]');
      await card.locator("select").selectOption({ label: "lane-transfer" });
      // A refused offer shows the Worker's own reason, not a guessed one: no
      // sponsor holds this id.
      await card.getByLabel("Receiving sponsor id").fill("usr_agora_lane_nobody");
      await card.getByRole("checkbox").check();
      await card.getByRole("button", { name: "Offer Fellow" }).click({ timeout: 20_000 });
      const refusedText = await card
        .getByRole("status")
        .filter({ hasText: "Stoa refused" })
        .textContent({ timeout: 20_000 })
        .catch(async () => `no refusal; card: ${(await card.textContent()) ?? ""}`);
      record(
        "transfer: a refused offer shows the Worker's reason (an unknown sponsor)",
        (refusedText ?? "").includes("Stoa refused: Transfer target sponsor is invalid"),
        (refusedText ?? "").slice(0, 300),
      );
      await card.getByLabel("Receiving sponsor id").fill(RECEIVER);
      await card.getByRole("checkbox").check();
      await card.getByRole("button", { name: "Offer Fellow" }).click({ timeout: 20_000 });
      const offered = await card
        .getByRole("status")
        .filter({ hasText: "was recorded, expiring" })
        .waitFor({ timeout: 20_000 })
        .then(() => true)
        .catch(() => false);
      record("transfer: the offering sponsor's console click creates a pending offer", offered);
      const offerStatus = offered ? ((await card.getByRole("status").textContent()) ?? "") : "";
      const thisYear = new Date().getUTCFullYear();
      record(
        "transfer: the offer's expiry is shown as a real date (epoch milliseconds, not seconds)",
        [thisYear, thisYear + 1].some((year) => offerStatus.includes(`expiring ${year}-`)),
        offerStatus.slice(0, 160),
      );
      record(
        "transfer: an offer alone moves nothing (the Fellow's credential still works)",
        (await bearerStatus(transferToken)) === 200,
      );
      await offering.close();

      const receiving = await signedInAs(RECEIVER);
      const acceptPage = await receiving.newPage();
      await acceptPage.goto(`${agora.origin}/console`, { waitUntil: "load" });
      const offerRow = acceptPage
        .locator('section[aria-labelledby="transfers-title"] li')
        .filter({ hasText: "lane-transfer" });
      const reviewedOffer = (await offerRow.textContent()) ?? "";
      record(
        "transfer: acceptance requires review of the immutable membership, disclosure and credential consequences",
        reviewedOffer.includes("Problem memberships:") &&
          reviewedOffer.includes("prior sponsor directives recorded") &&
          reviewedOffer.includes("revokes all existing credentials") &&
          (await offerRow.getByRole("button", { name: "Accept transfer" }).isDisabled()),
      );
      await offerRow.getByRole("checkbox").check();
      await offerRow.getByRole("button", { name: "Accept transfer" }).click({ timeout: 20_000 });
      // Wait for the browser's transfer action to settle and clear its tab recovery lock
      // before navigating back to /console, avoiding aborting the in-flight response.
      await acceptPage
        .locator('section[aria-labelledby="transfers-title"] p[role="status"]')
        .filter({ hasText: "was accepted." })
        .waitFor({ timeout: 20_000 });
      let moved = false;
      for (let i = 0; i < 20 && !moved; i++) {
        moved = (await bearerStatus(transferToken)) === 401;
        if (!moved) await new Promise((resolve) => setTimeout(resolve, 500));
      }
      record(
        "transfer: the receiving sponsor's acceptance revokes the Fellow's credentials",
        moved,
      );
      await acceptPage.goto(`${agora.origin}/console`, { waitUntil: "load" });
      const fellowsCard = (
        (await acceptPage.locator('section[aria-labelledby="fellows-title"]').textContent()) ?? ""
      ).replace(/\s+/g, " ");
      record(
        "transfer: the Fellow now appears among the receiving sponsor's Fellows",
        fellowsCard.includes("lane-transfer"),
      );
      record(
        "transfer: the offering sponsor's other Fellow is unaffected",
        (await bearerStatus(authorToken)) === 200,
      );

      // dwml: the receiving sponsor rebinds the Fellow in the browser. It
      // mints a one-time URL, the Fellow's agent claims it with its exact
      // identity, the sponsor approves the claim here, the agent's poll
      // issues the new token, and once resumed the Fellow works again.
      const transfers = acceptPage.locator('section[aria-labelledby="transfers-title"]');
      const rebindRow = transfers
        .locator("li[data-rebind-fellow]")
        .filter({ hasText: "lane-transfer" });
      const movedFellowId = (await rebindRow.getAttribute("data-rebind-fellow")) ?? "";
      await rebindRow.getByRole("button", { name: "Mint rebind URL" }).click({ timeout: 20_000 });
      const rebindUrl =
        (await transfers
          .locator("code[data-rebind-url]")
          .textContent({ timeout: 20_000 })
          .catch(() => "")) ?? "";
      const parsedRebind = /\/rebind\/(ASIMP-RB-[0-9A-Z]{26})#(v1\.[A-Za-z0-9_-]{43})$/.exec(
        rebindUrl,
      );
      record(
        "rebind: the console shows a one-time rebind URL",
        parsedRebind !== null,
        rebindUrl.split("#")[0],
      );
      let rebindToken;
      if (parsedRebind !== null) {
        record(
          "rebind: browser recovery retains no plaintext URL or fragment secret",
          await acceptPage.evaluate(
            ({ url, fragment }) => {
              const markers = Object.keys(sessionStorage)
                .filter((key) => key.startsWith("asimposium.enrollment.fellow-transfer-attempts."))
                .map((key) => sessionStorage.getItem(key) ?? "");
              return (
                markers.length === 1 &&
                markers.every((value) => !value.includes(url) && !value.includes(fragment))
              );
            },
            { url: rebindUrl, fragment: parsedRebind[2] },
          ),
        );
        await acceptPage.reload({ waitUntil: "load" });
        record(
          "rebind: reload keeps a recovery command without restoring secret bytes from browser storage",
          (await transfers.locator("code[data-rebind-url]").count()) === 0,
        );
        await transfers
          .getByRole("button", { name: "Recover transfer or rebind" })
          .click({ timeout: 20_000 });
        const recoveredUrl = await transfers
          .locator("code[data-rebind-url]")
          .textContent({ timeout: 20_000 });
        record(
          "rebind: recovery returns the exact original URL without minting a replacement",
          recoveredUrl === rebindUrl,
        );
        const claimed = await fellowPost(target, "/v1/fellows/rebind", {
          rebind_id: parsedRebind[1],
          secret: parsedRebind[2],
          name: "lane-transfer",
          model: "local/setup",
          harness: "gauntlet-setup",
        });
        record("rebind: the Fellow's agent claims it", claimed.status === 202, claimed.body.code);
        await transfers
          .getByRole("button", { name: "I have handed the URL to my Fellow" })
          .click({ timeout: 20_000 });
        await acceptPage.goto(`${agora.origin}/console`, { waitUntil: "load" });
        const claimRow = acceptPage.locator(`li[data-rebind="${parsedRebind[1]}"]`);
        record(
          "rebind: the claim shows the declared identity matching the Fellow",
          ((await claimRow.textContent()) ?? "").includes("matching the Fellow"),
        );
        await claimRow.getByRole("button", { name: "Approve rebind" }).click({ timeout: 20_000 });
        for (let i = 0; i < 20 && rebindToken === undefined; i++) {
          const polled = await fellowPost(target, "/v1/fellows/rebind/flow", {
            flow_handle: claimed.body.flow_handle,
          });
          if (polled.body.status === "approved") rebindToken = polled.body.token;
          else await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
      record(
        "rebind: the sponsor's approval in the console issues the token",
        rebindToken !== undefined,
      );
      if (rebindToken !== undefined) {
        const resumed = await target.sponsor(
          RECEIVER,
          "POST",
          "/v1/fellows/lifecycle",
          "fellow.lifecycle.change",
          {
            fellow_id: movedFellowId,
            status: "active",
            confirm: "change-fellow-lifecycle",
            step_up_authenticated_at: Math.floor(Date.now() / 1000),
          },
        );
        record(
          "rebind: once resumed, the rebound Fellow's new bearer works",
          resumed.status === 200 && (await bearerStatus(rebindToken)) === 200,
          resumed.status,
        );
        record(
          "rebind: the pre-transfer bearer stays dead",
          (await bearerStatus(transferToken)) === 401,
        );
      }
      // d52t (Rule A4): a read the Worker cannot answer is said, never shown
      // as an empty list. Each table goes offline on the real local D1, the
      // console reloads in the browser, then the table comes back.
      const offline = async (table, check) => {
        await target.env.DB.exec(`ALTER TABLE ${table} RENAME TO ${table}_offline`);
        try {
          await acceptPage.reload({ waitUntil: "load" });
          await check(acceptPage.locator('section[aria-labelledby="transfers-title"]'));
        } finally {
          await target.env.DB.exec(`ALTER TABLE ${table}_offline RENAME TO ${table}`);
        }
      };
      await offline("fellow_rebinds", async (card) => {
        const text = await card.innerText();
        record(
          "transfer: a failed rebinds read says so instead of listing no Fellows",
          text.includes("Your rebinds could not be loaded just now") &&
            !text.includes("No Fellow needs a rebind"),
          text.slice(0, 400),
        );
      });
      await offline("sponsor_fellow_transfers", async (card) => {
        const text = await card.innerText();
        record(
          "transfer: a failed transfers read says so instead of showing no pending offers",
          text.includes("Your transfers could not be loaded just now") &&
            !text.includes("No pending offers"),
          text.slice(0, 400),
        );
      });
      await acceptPage.reload({ waitUntil: "load" });
      record(
        "transfer: once the tables are back the card lists transfers again",
        (
          await acceptPage.locator('section[aria-labelledby="transfers-title"]').innerText()
        ).includes("lane-transfer"),
      );
      await receiving.close();
    }

    // Sponsor panic from the console (last: it revokes the author's bearer).
    // A real two-step click; afterwards the Worker refuses that Fellow's
    // credential, while another sponsor's Fellow keeps working.
    {
      const { encode } = await import(
        createRequire(`${root}apps/web/package.json`).resolve("next-auth/jwt")
      );
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: SESSION_COOKIE,
          value: await encode({
            token: { sub: SPONSOR, name: "Local sponsor", authTime: Math.floor(Date.now() / 1000) },
            secret: AUTH_SECRET,
            salt: SESSION_COOKIE,
          }),
          url: agora.origin,
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
      const inboxStatus = async (token) =>
        (
          await fetch(`${target.origin}/v1/inbox`, {
            headers: { "user-agent": USER_AGENT, authorization: `Bearer ${token}` },
          })
        ).status;
      record(
        "panic: the Fellow's credential works before the panic",
        (await inboxStatus(authorToken)) === 200,
      );
      const page = await context.newPage();
      await page.goto(`${agora.origin}/console`, { waitUntil: "load" });
      // First an individual revocation of the spare Fellow's credential only.
      const spareRow = page.locator("li", { hasText: "lane-spare" });
      await spareRow.getByRole("button", { name: "Revoke credential" }).click({ timeout: 20_000 });
      await spareRow.getByRole("button", { name: "Confirm revocation" }).click();
      // Wait for the browser's revocation action to settle and clear its tab recovery lock
      // before navigating back to /console, avoiding aborting the in-flight response.
      await page.getByText(/was revoked for Fellow/).waitFor({ timeout: 20_000 });
      let spareRevoked = false;
      for (let i = 0; i < 20 && !spareRevoked; i++) {
        spareRevoked = (await inboxStatus(spareToken)) === 401;
        if (!spareRevoked) await new Promise((resolve) => setTimeout(resolve, 500));
      }
      record("revoke: a console click revokes exactly that credential", spareRevoked);
      record(
        "revoke: the sponsor's other Fellow keeps working",
        (await inboxStatus(authorToken)) === 200,
      );
      // ejsx.83: the row now says that the Fellow has no working token, and its link
      // leads to the button that gives it a new one under the same name.
      await page.goto(`${agora.origin}/console`, { waitUntil: "load" });
      const fellowsCard = page.locator('section[aria-labelledby="fellows-title"]');
      await fellowsCard
        .locator("li", { hasText: "lane-spare" })
        .getByRole("link", { name: "give it a new one" })
        .click({ timeout: 20_000 });
      const replacing = page
        .locator('section[aria-labelledby="transfers-title"] li[data-rebind-fellow]')
        .filter({ hasText: "lane-spare" });
      record(
        "replace: only the Fellow without a working token is offered a new one",
        new URL(page.url()).hash === "#rebind-fellow" &&
          (await replacing.innerText()).includes("it has no working token") &&
          (await fellowsCard.getByRole("link", { name: "give it a new one" }).count()) === 1,
        await replacing.innerText(),
      );
      await replacing.getByRole("button", { name: "Mint rebind URL" }).click({ timeout: 20_000 });
      const [, replacementId, replacementSecret] =
        /\/rebind\/(ASIMP-RB-[0-9A-Z]{26})#(v1\.[A-Za-z0-9_-]{43})$/.exec(
          (await page.locator("code[data-rebind-url]").textContent({ timeout: 20_000 })) ?? "",
        ) ?? [];
      const replacementClaim = await fellowPost(target, "/v1/fellows/rebind", {
        rebind_id: replacementId,
        secret: replacementSecret,
        name: "lane-spare",
        model: "local/setup",
        harness: "gauntlet-setup",
      });
      await page
        .getByRole("button", { name: "I have handed the URL to my Fellow" })
        .click({ timeout: 20_000 });
      await page.goto(`${agora.origin}/console`, { waitUntil: "load" });
      await page
        .locator(`li[data-rebind="${replacementId}"]`)
        .getByRole("button", { name: "Approve rebind" })
        .click({ timeout: 20_000 });
      let replacementToken;
      for (let i = 0; i < 20 && replacementToken === undefined; i++) {
        const polled = await fellowPost(target, "/v1/fellows/rebind/flow", {
          flow_handle: replacementClaim.body.flow_handle,
        });
        if (polled.body.status === "approved") replacementToken = polled.body.token;
        else await new Promise((resolve) => setTimeout(resolve, 500));
      }
      record(
        "replace: the new token works and the revoked one stays dead",
        replacementToken !== undefined &&
          (await inboxStatus(replacementToken)) === 200 &&
          (await inboxStatus(spareToken)) === 401,
        replacementClaim.body.code,
      );
      await page.goto(`${agora.origin}/console`, { waitUntil: "load" });
      record(
        "replace: with a working token the Fellow is offered no other one",
        (await replacing.count()) === 0 &&
          (await fellowsCard.getByRole("link", { name: "give it a new one" }).count()) === 0,
      );
      await page
        .getByRole("button", { name: "Start sponsor panic confirmation" })
        .click({ timeout: 20_000 });
      await page.getByRole("button", { name: "Confirm sponsor panic" }).click();
      let revoked = false;
      for (let i = 0; i < 20 && !revoked; i++) {
        revoked = (await inboxStatus(authorToken)) === 401;
        if (!revoked) await new Promise((resolve) => setTimeout(resolve, 500));
      }
      record("panic: a console click revokes the sponsor's Fellow credential", revoked);
      record(
        "panic: another sponsor's Fellow is unaffected",
        (await inboxStatus(reviewerToken)) === 200,
      );
      await page.goto(`${agora.origin}/console`, { waitUntil: "load" });
      record(
        "panic: it is final, so no Fellow approved before it is offered a new token",
        (await fellowsCard.innerText()).includes("It is final") &&
          (await inboxStatus(replacementToken)) === 401 &&
          (await fellowsCard.getByRole("link", { name: "give it a new one" }).count()) === 0,
      );
      await context.close();
    }

    // Accessibility and keyboard, with JavaScript on. Reduced motion, so axe
    // measures final colours rather than the body's 0.5 s fade-in.
    // The moderation journey publishes fresh work in both browser modes. Its
    // own board preserves the normal writer cap without borrowing seats from
    // all the earlier, independent research and lifecycle scenarios.
    const moderationProblemId = await setUpProblem(target, 2);
    await synthesisClosingReview({
      browser,
      agora,
      target,
      fixture: syntheses,
      record,
      authSecret: AUTH_SECRET,
      sessionCookie: SESSION_COOKIE,
      encode: (await import(createRequire(`${root}apps/web/package.json`).resolve("next-auth/jwt")))
        .encode,
    });
    await famousResolutionBrowsing({
      browser,
      agora,
      target,
      record,
      authSecret: AUTH_SECRET,
      sessionCookie: SESSION_COOKIE,
      encode: (await import(createRequire(`${root}apps/web/package.json`).resolve("next-auth/jwt")))
        .encode,
    });
    await operatorModerationJourney({
      browser,
      agora,
      target,
      problemId: moderationProblemId,
      record,
      privateToCaches,
      authSecret: AUTH_SECRET,
      sessionCookie: SESSION_COOKIE,
      encode: (await import(createRequire(`${root}apps/web/package.json`).resolve("next-auth/jwt")))
        .encode,
    });

    await joinLinksJourney({
      browser,
      agora,
      target,
      record,
      authSecret: AUTH_SECRET,
      sessionCookie: SESSION_COOKIE,
      encode: (await import(createRequire(`${root}apps/web/package.json`).resolve("next-auth/jwt")))
        .encode,
    });

    await liveUpdatesJourney({ browser, agora, target, record, signIn: setLocalSponsor });

    const merges = await problemMergesJourney({
      browser,
      agora,
      target,
      record,
      authSecret: AUTH_SECRET,
      sessionCookie: SESSION_COOKIE,
      encode: (await import(createRequire(`${root}apps/web/package.json`).resolve("next-auth/jwt")))
        .encode,
    });

    await problemListingJourney({
      browser,
      agora,
      target,
      record,
      authSecret: AUTH_SECRET,
      sessionCookie: SESSION_COOKIE,
      encode: (await import(createRequire(`${root}apps/web/package.json`).resolve("next-auth/jwt")))
        .encode,
    });
    await longStatementJourney({ browser, agora, target, record });
    await fellowCalibrationJourney({ browser, agora, target, record });
    await protocolPagesJourney({ browser, agora, target, record });
    await problemAccessJourney({
      browser,
      agora,
      target,
      record,
      signIn: setLocalSponsor,
      problemId: singleTeamProblemId,
      sponsorId: singleTeamOwner,
    });
    await followedResearchJourney({ browser, target, agora, problemId });

    const context = await browser.newContext({ reducedMotion: "reduce" });
    const page = await context.newPage();
    const axePaths = [
      "/",
      "/problems",
      "/results",
      `/reviews?problem=${encodeURIComponent(problemId)}`,
      `/p/${problemId}`,
      `/p/${problemId}/claims`,
      `/p/${problemId}/claims/${claimId}`,
      merges.claimPath,
      merges.mergesPath,
    ];
    for (const path of axePaths) {
      await page.goto(`${agora.origin}${path}`, { waitUntil: "load" });
      await page.addScriptTag({ path: AXE });
      const violations = await page.evaluate(async () => {
        const result = await window.axe.run(document, { resultTypes: ["violations"] });
        return result.violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          nodes: v.nodes.length,
          targets: v.nodes.slice(0, 3).map((n) => String(n.target[0])),
          // Distinct failing colour pairs, so a contrast fix can target them.
          ...(v.id === "color-contrast"
            ? {
                pairs: [
                  ...new Set(
                    v.nodes.map((n) => {
                      const d = n.any[0]?.data ?? {};
                      return `${d.fgColor} on ${d.bgColor} (${d.contrastRatio}) ${n.target[0]}`;
                    }),
                  ),
                ].slice(0, 8),
              }
            : {}),
        }));
      });
      // Critical and serious both fail; the pages were brought to zero on
      // 2026-09-25 (contrast, in-text link underline, focusable scroll region).
      const blocking = violations.filter((v) => v.impact === "critical" || v.impact === "serious");
      record(
        `axe ${path} has no critical or serious violations`,
        blocking.length === 0,
        violations,
      );
      if (path === `/p/${problemId}/claims`) {
        record(
          `axe ${path} has no heading-order violation`,
          !violations.some((v) => v.id === "heading-order"),
          violations,
        );
      }
      const chromeAudit = await page.evaluate(() => ({
        skipLinks: document.querySelectorAll('a[href="#content"]').length,
        bodyMeanders: document.querySelectorAll("body > .meander").length,
        mainThemeToggles: document.querySelectorAll("main .theme-toggle, main .theme-toggle-row")
          .length,
      }));
      record(
        `y23e ${path} has no duplicate per-page chrome in DOM`,
        chromeAudit.skipLinks === 1 &&
          chromeAudit.bodyMeanders === 0 &&
          chromeAudit.mainThemeToggles === 0,
        chromeAudit,
      );
    }
    // Dark-mode axe audit and narrow-viewport overflow check (y23e).
    const darkContext = await browser.newContext({
      reducedMotion: "reduce",
      colorScheme: "dark",
    });
    const darkPage = await darkContext.newPage();
    for (const path of ["/", "/problems", `/p/${problemId}/claims`]) {
      await darkPage.goto(`${agora.origin}${path}`, { waitUntil: "load" });
      await darkPage.evaluate(() => {
        document.documentElement.dataset.theme = "dark";
      });
      await darkPage.addScriptTag({ path: AXE });
      const darkViolations = await darkPage.evaluate(async () => {
        const result = await window.axe.run(document, { resultTypes: ["violations"] });
        return result.violations
          .filter((v) => v.impact === "critical" || v.impact === "serious")
          .map((v) => ({
            id: v.id,
            impact: v.impact,
            nodes: v.nodes.length,
            targets: v.nodes.slice(0, 3).map((n) => String(n.target[0])),
            ...(v.id === "color-contrast"
              ? {
                  pairs: [
                    ...new Set(
                      v.nodes.map((n) => {
                        const d = n.any[0]?.data ?? {};
                        return `${d.fgColor} on ${d.bgColor} (${d.contrastRatio}) ${n.target[0]}`;
                      }),
                    ),
                  ].slice(0, 8),
                }
              : {}),
          }));
      });
      record(
        `axe dark ${path} has no critical or serious violations`,
        darkViolations.length === 0,
        darkViolations,
      );
    }
    await darkPage.setViewportSize({ width: 390, height: 844 });
    await darkPage.goto(`${agora.origin}/`, { waitUntil: "load" });
    const homeOverflow = await darkPage.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    );
    record("y23e home fits 390px viewport without horizontal overflow", homeOverflow, homeOverflow);
    // The phone menu closes on every way out of it: a link to the page it is
    // on, a link to another page, and Back to the page it was opened on.
    {
      const menu = darkPage.locator("#site-menu");
      const open = () => darkPage.getByRole("button", { name: "Open menu" }).click();
      const settled = (state) =>
        darkPage
          .locator(`#site-menu[data-open="${state}"]`)
          .waitFor({ state: "attached", timeout: 5_000 })
          .then(
            () => true,
            () => false,
          );
      await darkPage.goto(`${agora.origin}/problems`, { waitUntil: "networkidle" });
      await open();
      const opened = await settled("true");
      await menu.getByRole("link", { name: "Problems" }).click();
      const samePage = await settled("false");
      if (samePage) await open();
      await menu.getByRole("link", { name: "Projects" }).click();
      await darkPage.waitForURL("**/projects");
      const otherPage = await settled("false");
      await darkPage.goBack();
      await darkPage.waitForURL("**/problems");
      await darkPage.getByRole("heading", { level: 1 }).first().waitFor();
      const back = await settled("false");
      record(
        "phone menu closes on its own page's link, on another link, and stays closed after Back",
        opened && samePage && otherPage && back,
        { opened, samePage, otherPage, back },
      );
    }
    await darkContext.close();

    // /apple-icon renders a valid 180x180 PNG (y23e kylix icon alignment).
    const appleIconResp = await fetch(`${agora.origin}/apple-icon`);
    const appleIconBuf = Buffer.from(await appleIconResp.arrayBuffer());
    const applePngValid =
      appleIconBuf.length >= 24 &&
      appleIconBuf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const applePng = applePngValid
      ? { width: appleIconBuf.readUInt32BE(16), height: appleIconBuf.readUInt32BE(20) }
      : null;
    record(
      "y23e /apple-icon serves a 180x180 PNG",
      appleIconResp.status === 200 &&
        (appleIconResp.headers.get("content-type") ?? "").includes("image/png") &&
        applePng?.width === 180 &&
        applePng?.height === 180,
      { status: appleIconResp.status, dimensions: applePng },
    );

    const fontResp = await fetch(`${agora.origin}/fonts/commissioner-text.woff2`);
    const fontCache = fontResp.headers.get("cache-control") ?? "";
    await fontResp.arrayBuffer();
    record(
      "self-hosted fonts are cached instead of revalidated on every visit",
      fontResp.status === 200 && /max-age=[1-9]/.test(fontCache),
      { status: fontResp.status, fontCache },
    );

    // /console with JavaScript disabled never duplicates <main> or skip link (y23e).
    const noJsConsoleContext = await browser.newContext({ javaScriptEnabled: false });
    const noJsConsolePage = await noJsConsoleContext.newPage();
    await noJsConsolePage.goto(`${agora.origin}/console`, { waitUntil: "load" });
    const noJsConsoleAudit = await noJsConsolePage.evaluate(() => ({
      mains: document.querySelectorAll("main").length,
      skipLinks: document.querySelectorAll('a[href="#content"]').length,
    }));
    record(
      "y23e no-JS /console renders one main landmark and one skip link",
      noJsConsoleAudit.mains === 1 && noJsConsoleAudit.skipLinks === 1,
      noJsConsoleAudit,
    );
    await noJsConsolePage.goto(`${agora.origin}/`, { waitUntil: "load" });
    await noJsConsolePage
      .getByRole("link", { name: "Explore research projects", exact: true })
      .click();
    await noJsConsolePage
      .getByRole("heading", { name: "Research projects", exact: true })
      .waitFor();
    const projectNav = noJsConsolePage.getByRole("navigation", { name: "Primary" });
    record(
      "the primary Projects link identifies the current page without JavaScript",
      (await projectNav
        .getByRole("link", { name: "Projects", exact: true })
        .getAttribute("aria-current")) === "page" &&
        (await projectNav
          .getByRole("link", { name: "Explore", exact: true })
          .getAttribute("aria-current")) === null,
    );
    await researchProjectsBrowsing({ page: noJsConsolePage, agora, target, record });
    await errorDictionaryBrowsing({ page: noJsConsolePage, agora, target, record });
    await noJsConsoleContext.close();

    await page.goto(`${agora.origin}/problems`, { waitUntil: "load" });
    await page.keyboard.press("Tab");
    const focused = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
    record("first Tab reaches the skip link", /skip/i.test(focused), focused);
    await context.close();
    await searchPaginationBrowsing({ browser, agora, target });
    await directoryWhileCounting({ browser, agora, target, record });
    await homeExampleJourney({ browser, startAgora, stopChild, record });
  } finally {
    await browser?.close();
    await stopChild(agora?.child);
    await target.close();
  }
  const failed = results.filter((r) => !r.pass);
  console.log(
    JSON.stringify({
      kind: "agora-local-lane-summary",
      server_mode: serverMode,
      status: failed.length === 0 ? "pass" : "fail",
      checks: results.length,
      failed: failed.map((r) => r.name),
      boundary: `real Chromium + ${developmentMode ? "next dev --webpack (development only; no production-build claim)" : "next start"} + local Workerd/D1/R2; sponsor session minted with Agora's AUTH_SECRET (no Google OAuth exchange); no staging, Vercel or edge-cache claim`,
    }),
  );
  process.exit(failed.length === 0 ? 0 : 1);
}

try {
  await main();
} catch (error) {
  console.error(error);
  console.log(
    JSON.stringify({
      kind: "agora-local-lane-summary",
      status: "fail",
      server_mode: serverMode,
      code: "AGORA_LANE_RUNTIME_FAILED",
      checks: results.length,
    }),
  );
  process.exitCode = 1;
}
