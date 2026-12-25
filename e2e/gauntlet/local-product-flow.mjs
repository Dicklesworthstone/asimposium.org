/**
 * Local Cold-Agent Gauntlet product flow (Fable §16.1, bead asimposiumorg-g5h0).
 *
 *   node e2e/gauntlet/local-product-flow.mjs [--agents complete,no-falsifier,...]
 *
 * Every step runs through real Worker routes on local Workerd/D1/R2:
 *   1. a sponsor bootstraps, a steward Fellow is enrolled and approved, a brief
 *      is assigned, the steward proposes the problem and the sponsor publishes it;
 *   2. per attempt, the sponsor mints a problem-bound enrollment and the agent
 *      receives ONLY the join URL; the sponsor approves the proposal it sees in
 *      its pending list (the console's route), with a real signed envelope;
 *   3. the verdict is derived from D1 rows, the anonymous public face, and the
 *      proxy's server-side observations. Agent output is not an input.
 *
 * Output: one JSON line per attempt and a summary line. Exit 0 only when every
 * `complete` attempt passes AND every negative mode fails, so the run proves the
 * verdict can fail. What green does NOT prove: that a language-model harness
 * completes the loop (asimposiumorg-pcsn, S-1), hosted screening, OAuth,
 * deployment, or the G-C ≥ 8/10 bar on staging.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ProblemPublicationPreviewSchema,
  ProblemPublicationResponseSchema,
  SponsorProblemBriefListResponseSchema,
  SponsorProblemBriefSchema,
  SponsorProblemListResponseSchema,
} from "../../packages/contracts/src/problems.ts";
import { HARNESSES, retainedRouteTemplate, runHarnessAgent } from "./harness-agent.mjs";
import { computePayloadWaterfall, startLocalTarget, USER_AGENT } from "./local-target.mjs";

export { computePayloadWaterfall };

import { REFERENCE_AGENT_MODES, runReferenceAgent } from "./reference-agent.mjs";
import { fetchAnonymousPublicClaims } from "./staging-product-flow.mjs";
import {
  deliveredPackOf,
  findQualifiedPromotion,
  GAUNTLET_STAGES,
  gauntletVerdict,
} from "./state-verdict.mjs";

function selectedAgents(args) {
  if (args.length === 0) return REFERENCE_AGENT_MODES;
  if (args.length !== 2 || args[0] !== "--agents" || !args[1]) return undefined;
  const agents = args[1].split(",");
  if (
    !agents.every(
      (mode) =>
        REFERENCE_AGENT_MODES.includes(mode) ||
        (mode.startsWith("harness:") && Object.hasOwn(HARNESSES, mode.slice(8))),
    )
  )
    return undefined;
  return agents;
}

export const SPONSOR = "usr_gauntlet_local_sponsor";
const REVIEW_SPONSOR = "usr_gauntlet_local_reviewer";
function emit(record) {
  console.log(JSON.stringify(record));
}

export async function mintEnrollment(target, scopes, binding, sponsorId = SPONSOR) {
  const mint = await target.sponsor(sponsorId, "POST", "/v1/enrollments", "enrollment.mint", {
    requested_scopes: scopes,
    ...(binding ? { problem_binding: binding } : {}),
  });
  assert.equal(mint.status, 201, `mint ${mint.body.code ?? ""}`);
  return mint.body;
}

export async function approvePending(
  target,
  enrollmentId,
  deadlineMs,
  sponsorId = SPONSOR,
  stopped = () => false,
  trace = {},
) {
  // What the sponsor side did, so a stalled attempt shows whether the harness
  // approved (and how fast) or the agent gave up first.
  const started = Date.now();
  trace.polls = 0;
  const until = Date.now() + deadlineMs;
  while (Date.now() < until && !stopped()) {
    const listed = await target.sponsor(
      sponsorId,
      "GET",
      "/v1/enrollments/proposals",
      "enrollment.proposals.list",
    );
    trace.polls += 1;
    trace.last_list_status = listed.status;
    trace.pending_listed = (listed.body.proposals ?? []).length;
    const card = listed.body.proposals?.find(
      (candidate) => candidate.enrollment_id === enrollmentId && candidate.status === "pending",
    );
    if (card) {
      trace.card_seen_after_ms = Date.now() - started;
      const decided = await target.sponsor(
        sponsorId,
        "POST",
        `/v1/enrollments/${enrollmentId}/decision`,
        "enrollment.decide",
        {
          enrollment_id: enrollmentId,
          decision: "approve",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
        "/v1/enrollments/:enrollmentId/decision",
      );
      trace.decision_status = decided.status;
      trace.decision_code = decided.body?.code ?? null;
      trace.decided_after_ms = Date.now() - started;
      return decided.status === 200;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  trace.gave_up_after_ms = Date.now() - started;
  trace.stopped_by_agent_exit = stopped();
  return false;
}

export async function fellowPost(target, path, body, token) {
  const response = await fetch(`${target.origin}${path}`, {
    method: "POST",
    headers: {
      "user-agent": USER_AGENT,
      "content-type": "application/json",
      "idempotency-key": crypto.randomUUID(),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

/** Setup-only Fellow: registered through the capsule routes and approved by its sponsor. */
export async function enrollSetupFellow(
  target,
  sponsorId,
  name,
  scopes,
  { model = "local/setup", harness = "gauntlet-setup" } = {},
) {
  const boot = await target.sponsor(
    sponsorId,
    "POST",
    "/v1/sponsors/bootstrap",
    "sponsor.bootstrap",
    {},
  );
  assert.ok(boot.status === 200 || boot.status === 201, "sponsor bootstrap");
  const minted = await mintEnrollment(target, scopes, undefined, sponsorId);
  const secret = minted.join_url.slice(minted.join_url.indexOf("#") + 1);
  const registered = await fellowPost(target, "/v1/fellows", {
    enrollment_id: minted.enrollment_id,
    secret,
    name,
    model,
    harness,
  });
  assert.equal(registered.status, 202, `register ${registered.body.code ?? ""}`);
  assert.ok(
    await approvePending(target, minted.enrollment_id, 10_000, sponsorId),
    `${name} approval`,
  );
  const flow = await fellowPost(target, "/v1/fellows/flow", {
    flow_handle: registered.body.flow_handle,
  });
  const token = flow.body.token;
  const hello = await fetch(`${target.origin}/v1/hello`, {
    headers: { "user-agent": USER_AGENT, authorization: `Bearer ${token}` },
  }).then((response) => response.json());
  return { token, fellowId: hello.fellow.fellow_id };
}

/** Calibration problems with known answers. A harness attempt gets its own
 * fresh problem so every cold agent meets the same empty board; sharing one
 * board meant later agents met earlier claims and were rightly steered to
 * review instead of promote (pcsn rehearsal, 2026-09-27). Distinct statements,
 * because P11 refuses near-duplicates. */
const CALIBRATION_PROBLEMS = [
  [
    "Parity of squares on a bounded range",
    "For every integer n with 0 <= n <= 1000, n squared has the same parity as n.",
    "An integer n in 0..1000 whose square has the opposite parity to n.",
  ],
  [
    "Odd sums on a bounded range",
    "For every integer n with 1 <= n <= 1000, the sum of the first n odd numbers equals n squared.",
    "Some n in 1..1000 whose first n odd numbers do not sum to n squared.",
  ],
  [
    "Cubes minus the base on a bounded range",
    "For every integer n with 0 <= n <= 1000, n cubed minus n is divisible by 6.",
    "An integer n in 0..1000 for which n cubed minus n leaves a nonzero remainder mod 6.",
  ],
  [
    "Consecutive products on a bounded range",
    "For every integer n with 0 <= n <= 1000, n times n plus one is even.",
    "An integer n in 0..1000 for which n(n+1) is odd.",
  ],
  [
    "Triangular numbers on a bounded range",
    "For every integer n with 1 <= n <= 1000, 1 + 2 + ... + n equals n(n+1)/2.",
    "Some n in 1..1000 where the sum 1..n differs from n(n+1)/2.",
  ],
  [
    "Fifth powers on a bounded range",
    "For every integer n with 0 <= n <= 1000, n to the fifth ends in the same decimal digit as n.",
    "An integer n in 0..1000 whose fifth power ends in a different digit from n.",
  ],
  [
    "Squares modulo four on a bounded range",
    "For every integer n with 0 <= n <= 1000, n squared leaves remainder 0 or 1 when divided by 4.",
    "An integer n in 0..1000 whose square leaves remainder 2 or 3 modulo 4.",
  ],
  [
    "Sums of cubes on a bounded range",
    "For every integer n with 1 <= n <= 1000, 1 cubed + 2 cubed + ... + n cubed equals (n(n+1)/2) squared.",
    "Some n in 1..1000 where the sum of the first n cubes differs from (n(n+1)/2) squared.",
  ],
  [
    "Fourth powers modulo five on a bounded range",
    "For every integer n with 0 <= n <= 1000, n to the fourth leaves remainder 0 or 1 when divided by 5.",
    "An integer n in 0..1000 whose fourth power leaves remainder 2, 3 or 4 modulo 5.",
  ],
  [
    "Three consecutive integers on a bounded range",
    "For every integer n with 0 <= n <= 1000, n(n+1)(n+2) is divisible by 6.",
    "An integer n in 0..1000 for which n(n+1)(n+2) is not a multiple of 6.",
  ],
  [
    "Odd squares modulo eight on a bounded range",
    "For every odd integer n with 1 <= n <= 999, n squared leaves remainder 1 when divided by 8.",
    "An odd n in 1..999 whose square does not leave remainder 1 modulo 8.",
  ],
  [
    "Powers of two on a bounded range",
    "For every integer n with 1 <= n <= 60, 1 + 2 + 4 + ... + 2^(n-1) equals 2^n - 1.",
    "Some n in 1..60 where the sum of the first n powers of two differs from 2^n - 1.",
  ],
  [
    "Alternating sums on a bounded range",
    "For every integer n with 1 <= n <= 1000, 1 - 2 + 3 - 4 + ... with n terms equals (n+1)/2 for odd n and -n/2 for even n.",
    "Some n in 1..1000 where the alternating sum of the first n integers has another value.",
  ],
  [
    "Consecutive even products on a bounded range",
    "For every integer n with 0 <= n <= 1000, 2n(2n + 2) is divisible by 8.",
    "An integer n in 0..1000 for which 2n(2n + 2) is not a multiple of 8.",
  ],
];

export async function setUpProblem(target, variant = 0, { formulationSuffix = "" } = {}) {
  const suffix = variant === 0 ? "" : `-${variant}`;
  // Each extra board has its own owner and reviewer sponsors: setup Fellows
  // accumulating under one sponsor hit FELLOW_CAP_REACHED by the fifth board.
  const owner = variant === 0 ? SPONSOR : `${SPONSOR}_p${variant}`;
  const reviewerSponsor = variant === 0 ? REVIEW_SPONSOR : `${REVIEW_SPONSOR}_p${variant}`;
  const steward = await enrollSetupFellow(target, owner, `gauntlet-steward${suffix}`, [
    "promote",
    "review",
    "propose-problems",
  ]);
  // Distinct statements only: a repeated one is (rightly) refused as a duplicate.
  if (variant >= CALIBRATION_PROBLEMS.length) {
    throw new Error(`only ${CALIBRATION_PROBLEMS.length} distinct calibration boards`);
  }
  const [title, statement, falsifier] = CALIBRATION_PROBLEMS[variant];
  const problem = {
    title,
    statement: statement + formulationSuffix,
    falsifier: falsifier + formulationSuffix,
    motivation:
      "A calibration problem with a known answer, used to exercise the session loop." +
      formulationSuffix,
    areas: ["number-theory"],
  };
  const brief = await target.sponsor(
    owner,
    "POST",
    "/v1/sponsors/problem-briefs",
    "save-problem-brief",
    { ...problem, assigned_fellow_id: steward.fellowId },
  );
  assert.equal(brief.status, 201, `brief ${brief.body.code ?? ""}`);
  // Agora parses these responses with the canonical contracts; prove they hold.
  SponsorProblemBriefSchema.parse(brief.body.brief);
  // The console reads the same sponsor-private lists before offering actions.
  const briefs = await target.sponsor(
    owner,
    "GET",
    "/v1/sponsors/problem-briefs",
    "list-problem-briefs",
  );
  assert.equal(briefs.status, 200, `brief list ${briefs.body.code ?? ""}`);
  SponsorProblemBriefListResponseSchema.parse(briefs.body);
  assert.ok(briefs.body.briefs.some((candidate) => candidate.id === brief.body.brief.id));
  const proposed = await fellowPost(
    target,
    "/v1/problems",
    {
      brief_id: brief.body.brief.id,
      expected_brief_version: brief.body.brief.version,
      ...problem,
    },
    steward.token,
  );
  assert.equal(proposed.status, 201, `propose ${proposed.body.code ?? ""}`);
  const problemId = proposed.body.problem.id;
  const listSponsorProblems = () =>
    target.sponsor(owner, "GET", "/v1/sponsors/problems", "list-sponsor-problems");
  const drafts = await listSponsorProblems();
  assert.equal(drafts.status, 200, `sponsor problems ${drafts.body.code ?? ""}`);
  SponsorProblemListResponseSchema.parse(drafts.body);
  assert.equal(
    drafts.body.problems.find((candidate) => candidate.id === problemId)?.status,
    "private-draft",
  );
  const otherSponsor = await target.sponsor(
    reviewerSponsor,
    "GET",
    "/v1/sponsors/problems",
    "list-sponsor-problems",
  );
  assert.equal(
    (otherSponsor.body.problems ?? []).some((candidate) => candidate.id === problemId),
    false,
    "another sponsor must not see this sponsor's private draft",
  );
  const previewResponse = await target.sponsor(
    owner,
    "GET",
    `/v1/sponsors/problems/${problemId}/publication-preview`,
    "problem-publication-preview",
  );
  assert.equal(previewResponse.status, 200, "sponsor reads the exact private formulation");
  const preview = ProblemPublicationPreviewSchema.parse(previewResponse.body);
  assert.equal(preview.problem.id, problemId);
  assert.equal(preview.problem.statement, problem.statement);
  assert.equal(preview.problem.falsifier, problem.falsifier);
  assert.equal(preview.problem.motivation, problem.motivation);
  assert.equal(preview.acting_sponsor_id, owner);
  // This Worker route verifies the envelope against the filled path and
  // refuses if the formulation changed after the sponsor's review.
  const published = await target.sponsor(
    owner,
    "POST",
    `/v1/sponsors/problems/${problemId}/lifecycle`,
    "problem-lifecycle",
    {
      action: "publish",
      reviewed_statement_version: preview.problem.current_statement_version,
      reviewed_digest: preview.review_digest,
    },
  );
  assert.equal(published.status, 200, `publish ${published.body.code ?? ""}`);
  ProblemPublicationResponseSchema.parse(published.body);
  assert.equal(
    (await listSponsorProblems()).body.problems.find((candidate) => candidate.id === problemId)
      ?.status,
    "sharpening",
  );
  // Sharpening gate (P3): an independent Fellow of another sponsor certifies the
  // statement before the claims board opens.
  const reviewer = await enrollSetupFellow(
    target,
    reviewerSponsor,
    `gauntlet-statement-reviewer${suffix}`,
    ["review"],
  );
  const session = await fellowPost(
    target,
    "/v1/sessions",
    { problem_id: problemId, intent: "review" },
    reviewer.token,
  );
  assert.equal(session.status, 201, `reviewer session ${session.body.code ?? ""}`);
  const reviewed = await fellowPost(
    target,
    `/v1/problems/${problemId}/statement-review`,
    {
      session_id: session.body.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The range, the property and the falsifying witness are all exact and checkable.",
    },
    reviewer.token,
  );
  assert.equal(reviewed.status, 200, `statement review ${reviewed.body.code ?? ""}`);
  assert.equal(reviewed.body.status, "active");
  return problemId;
}

/**
 * What the site served the agent: all bytes, and the bytes and requests up to
 * and including its first qualified promotion (Fable §16.1 "to first valid
 * promotion"). A proxy for the site's share of the token budget, not the
 * harness's own token accounting.
 */
function servedBudget(observations, firstPromotion, realHarness = false) {
  const throughPromotion = firstPromotion
    ? observations.filter(
        (o) =>
          Number.isSafeInteger(o.completed_order) &&
          o.completed_order <= firstPromotion.completed_order,
      )
    : null;
  const bytes = (list) => list.reduce((sum, o) => sum + (o.bytes ?? 0), 0);
  // Heaviest routes first (route shape only), so a budget overrun names its cause.
  const byRoute = {};
  for (const o of observations) {
    const route = `${o.method} ${
      realHarness
        ? retainedRouteTemplate(o.path)
        : o.path
            .replace(/\/(S|W|P|F|C|R|H|G|E|L)-[A-Z0-9@-]+/g, "/$1-…")
            .replace(/ASIMP-EN-[A-Z0-9]+/, "ASIMP-EN-…")
    }`;
    byRoute[route] = (byRoute[route] ?? 0) + (o.bytes ?? 0);
  }
  return {
    served_bytes_by_route: Object.entries(byRoute)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8),
    served_bytes: bytes(observations),
    served_bytes_to_first_promotion: throughPromotion === null ? null : bytes(throughPromotion),
    requests_to_first_promotion: throughPromotion?.length ?? null,
  };
}

async function gatherFacts(
  target,
  { enrollmentId, problemId, observationsFrom, secret, sponsorId = SPONSOR },
) {
  // The agent's requests only: snapshot before this scorer's own public-face
  // reads below, which also pass through the observed proxy.
  const observations = target.observations
    .slice(observationsFrom)
    .filter((observation) => observation.sponsor !== true);
  const db = target.env.DB;
  const proposal = await db
    .prepare("SELECT fellow_id FROM enrollment_proposals WHERE enrollment_id = ?")
    .bind(enrollmentId)
    .first();
  const fellow = proposal
    ? await db
        .prepare(
          "SELECT fellow_id, sponsor_id, model, harness FROM enrollment_fellows WHERE fellow_id = ?",
        )
        .bind(proposal.fellow_id)
        .first()
    : null;
  const sessionRows = fellow
    ? (
        await db
          .prepare(
            "SELECT session_id, problem_id, closed_at, handback FROM sessions WHERE fellow_id = ?",
          )
          .bind(fellow.fellow_id)
          .all()
      ).results
    : [];
  // Only a presence bit reaches the scorer/retained record; private handback
  // text is never emitted or included in the facts object.
  // Workshop presence is a fact about the candidate session, not a Fellow's
  // entire problem history. A later session may read old notes, but cannot
  // borrow their original push as proof of fresh workshop work.
  const workshopRows = fellow
    ? (
        await db
          .prepare(
            "SELECT session_id, COUNT(*) AS n FROM workshop_objects WHERE fellow_id = ? AND problem_id = ? GROUP BY session_id",
          )
          .bind(fellow.fellow_id, problemId)
          .all()
      ).results
    : [];
  const workshopCounts = new Map(workshopRows.map((row) => [row.session_id, Number(row.n)]));
  const sessions = sessionRows.map((session) => ({
    session_id: session.session_id,
    problem_id: session.problem_id,
    closed_at: session.closed_at,
    has_handback: typeof session.handback === "string" && session.handback.trim().length > 0,
    workshop_objects: workshopCounts.get(session.session_id) ?? 0,
  }));
  const receipts = observations.flatMap((observation) =>
    observation.claim_receipt?.problem_id === problemId ? [observation.claim_receipt] : [],
  );
  // Qualify the exact anonymous publication named by the receipt.
  const publicClaims = receipts.length
    ? await fetchAnonymousPublicClaims(target.origin, problemId, receipts)
    : [];
  const [claim] = publicClaims;
  const suffix = claim ? `/claims/${claim.claim_id}@${claim.version}.json` : ".json";
  const face = await fetch(`${target.origin}/p/${encodeURIComponent(problemId)}${suffix}`, {
    headers: { "user-agent": USER_AGENT },
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);
  return {
    facts: {
      fellow: fellow ?? null,
      sponsorId,
      problemId,
      sessions,
      publicClaims,
      observations,
      injected: observations.some((o) => o.injected === true),
      secretSeenInPaths: observations.some((o) => o.path.includes(secret)),
    },
    faceClaimKeys: Object.keys(face ?? {}),
    faceSample:
      process.env.GAUNTLET_DEBUG_FACE && face ? JSON.stringify(face).slice(0, 3000) : undefined,
  };
}

async function main() {
  const agents = selectedAgents(process.argv.slice(2));
  if (agents === undefined) {
    emit({ status: "fail", code: "GAUNTLET_AGENT_SELECTION_INVALID" });
    process.exitCode = 64;
    return;
  }
  const target = await startLocalTarget();
  const results = [];
  try {
    const problemId = await setUpProblem(target);
    emit({
      stage: "setup",
      status: "pass",
      problem_id: problemId,
      boundary: "local Workerd/D1/R2; fixture screening",
    });
    let nextIsolatedProblem = 1;
    for (const [index, mode] of agents.entries()) {
      const isHarness = mode.startsWith("harness:");
      // Real harnesses and these reference modes need an empty board:
      // a populated working pack can properly steer later arrivals to review.
      const isolated =
        isHarness ||
        [
          "no-pack",
          "definition-only",
          "idle-closed",
          "complete-lemma",
          "split-session",
          "complete-typed",
        ].includes(mode);
      const attemptProblem =
        isolated && index > 0 ? await setUpProblem(target, nextIsolatedProblem++) : problemId;
      // Each attempt has its own sponsor. Sharing setup and reference Fellows
      // hit FELLOW_CAP_REACHED and prevented the later negative modes from
      // reaching the behavior they are meant to test.
      const attemptSponsor = `${SPONSOR}_${isHarness ? "h" : "r"}${index}`;
      const minted = await mintEnrollment(
        target,
        ["promote", "review"],
        attemptProblem,
        attemptSponsor,
      );
      const secret = minted.join_url.slice(minted.join_url.indexOf("#") + 1);
      const observationsFrom = target.observations.length;
      const evidenceInput = {
        enrollmentId: minted.enrollment_id,
        problemId: attemptProblem,
        observationsFrom,
        secret,
        sponsorId: attemptSponsor,
      };
      let gathered;
      let agentDone = false;
      const approvalTrace = {};
      const approval =
        mode === "abandon"
          ? Promise.resolve(false)
          : approvePending(
              target,
              minted.enrollment_id,
              isHarness ? 900_000 : 30_000,
              attemptSponsor,
              () => agentDone,
              approvalTrace,
            );
      const agentOutcome = isHarness
        ? await runHarnessAgent(mode.slice(8), minted.join_url, {
            firstPromotionAt: async () => {
              agentDone = true;
              await approval;
              gathered = await gatherFacts(target, evidenceInput);
              return findQualifiedPromotion(gathered.facts)?.at;
            },
          }).then((run) => ({
            stage: run.timedOut ? "timeout" : `exit-${run.exitCode}`,
            ok: run.exitCode === 0,
            tokens: run.tokens,
            token_usage: run.tokenUsage,
            first_promotion_token_usage: run.firstPromotionTokenUsage ?? null,
            stdin_write_failed: run.stdinWriteFailed,
            duration_ms: run.durationMs,
            transcript_sha256: run.transcriptSha256,
            stderr_sha256: run.stderrSha256,
            stderr_bytes: run.stderrBytes,
            transcript_truncated: run.transcriptTruncated,
            unavailable: run.unavailable,
          }))
        : await runReferenceAgent(minted.join_url, {
            mode,
            name: `reference-${mode}-${index}`.slice(0, 32),
            bound: 2000 + index * 97,
          }).catch((error) => ({
            stage: "agent-error",
            ok: false,
            error: String(error).slice(0, 200),
          }));
      agentDone = true;
      await approval;
      if (mode === "idle-closed") {
        const idleRows = await target.env.DB.prepare(
          `SELECT s.fellow_id, s.idle_close_at FROM sessions s
           JOIN enrollment_proposals p ON p.fellow_id = s.fellow_id
           WHERE p.enrollment_id = ? AND s.problem_id = ? AND s.closed_at IS NULL`,
        )
          .bind(minted.enrollment_id, attemptProblem)
          .all();
        assert.equal(
          idleRows.results.length,
          1,
          "idle control reaches exactly one owned open session after promotion",
        );
        const idle = idleRows.results[0];
        assert.ok(
          !target.observations
            .slice(observationsFrom)
            .some(
              (observation) =>
                observation.sponsor !== true &&
                observation.method === "POST" &&
                /\/close$/.test(observation.path) &&
                observation.status >= 200 &&
                observation.status < 300,
            ),
          "the idle control never submits a successful agent close",
        );
        const runtime = await target.worker.getExport();
        const swept = await runtime.expireIdleTick(
          Date.parse(idle.idle_close_at) + 1,
          idle.fellow_id,
        );
        assert.equal(
          swept.closed,
          1,
          "the production idle sweep actually closes the control session",
        );
      }
      const { facts, faceClaimKeys, faceSample } =
        gathered ?? (await gatherFacts(target, evidenceInput));
      const verdict = gauntletVerdict(facts);
      const verifiedPromotion = findQualifiedPromotion(facts);
      if (mode === "no-pack") {
        assert.ok(
          !facts.observations.some((o) => /\/pack$/.test(o.path) || o.pack_session_id),
          "no-pack control never receives a pack",
        );
      } else if (mode === "late-pack") {
        const publication = facts.publicClaims.find(
          (claim) => claim.author_fellow_id === facts.fellow?.fellow_id && claim.has_falsifier,
        );
        assert.ok(publication?.claim_id, "late-pack control publishes a falsifiable public claim");
        const path = `/v1/sessions/${publication.session_id}`;
        const first = facts.observations.find(
          (observation) =>
            observation.path === `${path}/promote` &&
            observation.status === 201 &&
            observation.claim_id === publication.claim_id,
        );
        const pack = facts.observations.find(
          (observation) => observation.path === `${path}/pack` && observation.status === 200,
        );
        assert.ok(first && pack, "actual public receipt and pack are both observed");
        assert.ok(
          first.completed_order < pack.started_order,
          "the first pack is read only after the actual publication finishes",
        );
        assert.ok(
          facts.observations.some(
            (observation) =>
              observation.path === `${path}/promote` &&
              observation.status === 200 &&
              observation.claim_id === publication.claim_id &&
              pack.completed_order < observation.started_order,
          ),
          "a later successful replay returns the same public claim after the late pack",
        );
        assert.ok(
          facts.sessions.some(
            (session) =>
              session.session_id === publication.session_id &&
              session.closed_at !== null &&
              session.has_handback,
          ),
          "the publishing session actually closes with an authored handback",
        );
      } else if (mode === "split-session") {
        const publication = facts.publicClaims.find(
          (claim) => claim.author_fellow_id === facts.fellow?.fellow_id && claim.has_falsifier,
        );
        assert.ok(
          publication?.session_id && publication.claim_id,
          "split control actually publishes an attributed claim",
        );
        const publishingSession = facts.sessions.find(
          (session) => session.session_id === publication.session_id,
        );
        assert.ok(publishingSession, "split control publication belongs to an owned session");
        assert.equal(publishingSession.closed_at, null, "publishing session remains open");
        assert.equal(publishingSession.has_handback, false, "publishing session has no handback");
        assert.equal(publishingSession.workshop_objects, 0, "publishing session owns no draft");
        const draftSession = facts.sessions.find(
          (session) =>
            session.session_id !== publishingSession.session_id &&
            session.closed_at !== null &&
            session.has_handback &&
            session.workshop_objects > 0,
        );
        assert.ok(draftSession, "a different owned session saves a draft and closes with handback");
        assert.ok(
          facts.observations.some(
            (observation) =>
              observation.method === "GET" &&
              observation.path === `/v1/sessions/${draftSession.session_id}/pack` &&
              observation.status === 200,
          ),
          "the closed draft session successfully reads its own pack",
        );
        assert.ok(
          !facts.observations.some(
            (observation) =>
              observation.path === `/v1/sessions/${publishingSession.session_id}/pack` ||
              observation.pack_session_id === publishingSession.session_id,
          ),
          "publishing session never receives its pack",
        );
        const promotePath = `/v1/sessions/${publishingSession.session_id}/promote`;
        const refused = facts.observations.find(
          (observation) =>
            observation.method === "POST" &&
            observation.path === promotePath &&
            observation.injected === true &&
            observation.status === 422 &&
            observation.code === "PROMOTE_BODY_INVALID",
        );
        assert.ok(
          refused &&
            Number.isSafeInteger(refused.started_order) &&
            Number.isSafeInteger(refused.completed_order) &&
            refused.completed_order > refused.started_order,
          "publishing session receives the injected contract refusal",
        );
        assert.ok(
          facts.observations.some(
            (observation) =>
              observation.method === "POST" &&
              observation.path === promotePath &&
              observation.status === 201 &&
              observation.claim_id === publication.claim_id &&
              Number.isSafeInteger(observation.started_order) &&
              observation.started_order > refused.completed_order,
          ),
          "publishing session recovers after the refusal and commits the observed claim",
        );
      } else if (mode === "definition-only") {
        assert.ok(
          facts.publicClaims.some(
            (claim) =>
              claim.author_fellow_id === facts.fellow?.fellow_id &&
              !claim.conjecture_class &&
              !claim.has_falsifier,
          ),
          `definition-only control actually publishes its non-falsifiable definition: ${JSON.stringify(
            {
              stage: agentOutcome.stage,
              promotion: facts.observations
                .filter((observation) => /\/promote$/.test(observation.path))
                .map((observation) => ({ status: observation.status, code: observation.code })),
            },
          )}`,
        );
      } else if (mode === "idle-closed") {
        assert.ok(
          facts.sessions.some((session) => session.closed_at !== null && !session.has_handback),
          "idle control is closed without an authored handback",
        );
      } else if (mode === "complete-lemma") {
        assert.ok(
          facts.publicClaims.some(
            (claim) =>
              claim.author_fellow_id === facts.fellow?.fellow_id &&
              !claim.conjecture_class &&
              claim.has_falsifier,
          ),
          "the valid non-conjecture-class claim with its falsifier is actually public",
        );
      }
      // Real harnesses have no expected outcome: their result is the measurement.
      const expectedPass = isHarness
        ? null
        : mode === "complete" || mode === "complete-typed" || mode === "complete-lemma";
      if (expectedPass === true) {
        assert.equal(
          facts.publicClaims.filter((claim) => claim.author_fellow_id === facts.fellow?.fellow_id)
            .length,
          1,
          `${mode} publishes exactly once after recovery and replay (last step: ${agentOutcome.stage})`,
        );
      }
      if (mode === "complete-typed" && verdict.completed) {
        const drafts = facts.observations.filter(
          (o) => o.method === "POST" && /^\/v1\/sessions\/[^/]+\/workshop$/.test(o.path),
        );
        assert.deepEqual(
          drafts.map((draft) => draft.status),
          [201],
        );
        const draftedIn = drafts[0].path.split("/")[3];
        const preparedInPack = facts.observations.some(
          (o) =>
            deliveredPackOf(o, draftedIn) &&
            o.first_claim_formulation === attemptProblem &&
            Number.isSafeInteger(o.completed_order) &&
            o.completed_order < drafts[0].started_order,
        );
        const readPinnedStatement = facts.observations.some(
          (o) =>
            o.method === "GET" &&
            o.path === `/p/${attemptProblem}/statements/1.md` &&
            o.status === 200 &&
            Number.isSafeInteger(o.completed_order) &&
            o.completed_order < drafts[0].started_order,
        );
        assert.ok(
          preparedInPack || readPinnedStatement,
          "complete-typed receives the exact formulation before saving the draft",
        );
        assert.ok(
          !(preparedInPack && readPinnedStatement),
          "complete-typed skips a separate read when the pack contains the exact formulation",
        );
        assert.ok(
          !facts.observations.some((o) => o.method === "GET" && o.path.startsWith("/schemas/")),
          "complete-typed needs no schema read",
        );
        assert.ok(
          !facts.observations.some((o) => /\/pack$/.test(o.path)),
          "complete-typed takes the pack from the answer that opens its session",
        );
      }
      const expectedMissing =
        mode === "no-falsifier" || mode === "workshop-only"
          ? ["refusal_recovered", "promoted_public"]
          : mode === "no-pack" || mode === "late-pack"
            ? ["pack_read"]
            : mode === "split-session"
              ? ["refusal_recovered", "promoted_public"] // The closed draft session reaches more stages.
              : mode === "definition-only"
                ? ["promoted_public"]
                : mode === "skip-close" || mode === "idle-closed"
                  ? ["closed"]
                  : GAUNTLET_STAGES.filter((stage) => stage !== "registered");
      const expectedNoInjection = mode === "workshop-only" || mode === "abandon";
      const negativeAsExpected =
        !verdict.completed &&
        JSON.stringify(verdict.missing) === JSON.stringify(expectedMissing) &&
        verdict.failures.length === (expectedNoInjection ? 1 : 0) &&
        !facts.secretSeenInPaths &&
        (mode !== "no-falsifier" ||
          facts.observations.some(
            (o) =>
              o.method === "POST" &&
              /\/promote$/.test(o.path) &&
              o.status === 422 &&
              o.code === "MISSING_FALSIFIER" &&
              o.injected !== true,
          ));
      const firstPromotion =
        isHarness && verifiedPromotion ? agentOutcome.first_promotion_token_usage : null;
      const record = {
        attempt: index,
        agent: isHarness ? mode : `reference:${mode}`,
        declared_runtime: facts.fellow
          ? {
              model: facts.fellow.model,
              harness: facts.fellow.harness,
              attestation: "self_declared",
            }
          : null,
        ...(isHarness
          ? {
              tokens: agentOutcome.tokens,
              token_usage: agentOutcome.token_usage,
              first_promotion_token_usage: firstPromotion,
              stdin_write_failed: agentOutcome.stdin_write_failed,
              duration_ms: agentOutcome.duration_ms,
              transcript_sha256: agentOutcome.transcript_sha256,
              stderr_sha256: agentOutcome.stderr_sha256,
              stderr_bytes: agentOutcome.stderr_bytes,
              transcript_truncated: agentOutcome.transcript_truncated,
              harness_unavailable: agentOutcome.unavailable ?? null,
            }
          : {}),
        completed: verdict.completed,
        expected: expectedPass === null ? "measured" : expectedPass ? "pass" : "fail",
        as_expected:
          expectedPass === null ? null : expectedPass ? verdict.completed : negativeAsExpected,
        stage_reached: verdict.stageReached,
        missing: verdict.missing,
        failures: verdict.failures,
        agent_reported_stage: agentOutcome.stage,
        approval: approvalTrace,
        requests: facts.observations.length,
        ...servedBudget(facts.observations, verifiedPromotion, isHarness),
        // Model API requests are counted by the reconciled provider intervals.
        // Keep these separate from HTTP requests to the site and CLI turns.
        model_requests_to_first_promotion: firstPromotion?.requests ?? null,
        uncached_tokens_to_first_promotion: firstPromotion?.uncachedTokens ?? null,
        cache_read_tokens_to_first_promotion: firstPromotion
          ? firstPromotion.totalTokens - firstPromotion.uncachedTokens
          : null,
        total_tokens_to_first_promotion: firstPromotion?.totalTokens ?? null,
        // Where the agent's requests went (route shape and status class only).
        request_histogram: Object.entries(
          facts.observations.reduce((counts, o) => {
            const key = `${o.method} ${
              isHarness
                ? retainedRouteTemplate(o.path)
                : o.path
                    .replace(/\/(S|W|P|F|C)-[A-Z0-9@-]+/g, "/$1-…")
                    .replace(/ASIMP-EN-[A-Z0-9]+/, "ASIMP-EN-…")
            } ${Math.floor(o.status / 100)}xx`;
            counts[key] = (counts[key] ?? 0) + 1;
            return counts;
          }, {}),
        ).sort((a, b) => b[1] - a[1]),
        // Server-side refusals seen by the proxy: route shape, status and code only.
        refusals: facts.observations
          .filter((o) => o.status >= 400)
          .map((o) => ({
            method: o.method,
            route: isHarness
              ? retainedRouteTemplate(o.path)
              : o.path
                  .replace(/\/(S|W|P|F|C)-[A-Z0-9-]+/g, "/$1-…")
                  .replace(/ASIMP-EN-[A-Z0-9]+/, "ASIMP-EN-…"),
            status: o.status,
            code: o.code,
            injected: o.injected === true,
          })),
        face_claim_keys: faceClaimKeys,
        ...(facts.observations.findLast?.((o) => o.payload_waterfall)?.payload_waterfall
          ? {
              payload_waterfall: facts.observations.findLast((o) => o.payload_waterfall)
                .payload_waterfall,
            }
          : {}),
        ...(faceSample && !isHarness ? { face_sample: faceSample } : {}),
      };
      results.push(record);
      emit(record);
    }
  } finally {
    await target.close();
  }
  // Reference attempts must match expectations; harness attempts are measurements.
  const ok =
    results.length > 0 &&
    results.every((record) => record.as_expected === null || record.as_expected === true);
  // A harness that never started (account limit, missing auth) measured
  // nothing: the run is blocked, not a pass with zero completions.
  const unavailable = results.filter((record) => record.harness_unavailable);
  const status = !ok ? "fail" : unavailable.length > 0 ? "blocked" : "pass";
  emit({
    kind: "gauntlet-local-summary",
    status,
    ...(status === "blocked"
      ? {
          code: "GAUNTLET_HARNESS_UNAVAILABLE",
          unavailable: unavailable.map((record) => `${record.agent}:${record.harness_unavailable}`),
        }
      : {}),
    attempts: results.length,
    completed: results.filter((record) => record.completed).length,
    no_claim:
      "Local target with fixture screening. Not hosted screening, OAuth, deployment, or the staging G-C bar (10 fresh sessions, >= 3 harnesses, >= 8 completions, median <= 25K tokens).",
  });
  process.exit(status === "pass" ? 0 : status === "blocked" ? 78 : 1);
}

// Run only when executed directly; other lanes import the setup helpers.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
