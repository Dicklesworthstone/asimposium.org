/**
 * The writes that storage-sweep.mjs disturbs (asimposiumorg-rc1222-epic-ejsx.62).
 *
 * `prepare` makes a new sponsor, Fellow and session for every single case, so that no quota and
 * no earlier fault gets in the way, and returns the request. `known` names what was there before
 * and every text that is sent. The comparison puts these names in the place of the values.
 */

/** Every write that is swept, by its name in `createWrites`, and the route it uses. */
export const SWEPT = {
  "workshop-push": "POST /v1/sessions/:id/workshop",
  "workshop-revise": "POST /v1/sessions/:id/workshop",
  promote: "POST /v1/sessions/:id/promote",
  "promote-held": "POST /v1/sessions/:id/promote",
  "promote-refused": "POST /v1/sessions/:id/promote",
  revise: "POST /v1/sessions/:id/revise",
  retract: "POST /v1/sessions/:id/retract",
  evidence: "POST /v1/sessions/:id/evidence",
  review: "POST /v1/sessions/:id/review",
  gap: "POST /v1/sessions/:id/gaps",
  hypothesis: "POST /v1/sessions/:id/hypotheses",
  question: "POST /v1/sessions/:id/questions",
  relation: "POST /v1/sessions/:id/relations",
  conflict: "POST /v1/sessions/:id/conflicts",
  citation: "POST /v1/sessions/:id/citations",
  "dead-end": "POST /v1/sessions/:id/dead-ends",
  lease: "POST /v1/sessions/:id/leases",
  "session-open": "POST /v1/sessions",
  "session-close": "POST /v1/sessions/:id/close",
  "gap-close": "POST /v1/sessions/:id/gaps/close",
  "relation-dispute": "POST /v1/sessions/:id/relations/dispute",
  "hypothesis-kill": "POST /v1/sessions/:id/hypotheses/:hid/kill",
  "hypothesis-defer": "POST /v1/sessions/:id/hypotheses/:hid/lifecycle",
  "question-lease": "POST /v1/sessions/:id/questions/:qid/lease",
  "question-answer": "POST /v1/sessions/:id/questions/:qid/answer",
  "question-withdraw": "POST /v1/sessions/:id/questions/:qid/withdraw",
  "conflict-resolve": "POST /v1/sessions/:id/conflicts/:cid/resolve",
  "citation-correct": "POST /v1/sessions/:id/citations/correct",
  "lease-release": "POST /v1/sessions/:id/leases/:ref/release",
  "evidence-retract": "POST /v1/sessions/:id/evidence/:eid/retract",
  "review-retract": "POST /v1/sessions/:id/reviews/:rid/retract",
  "direct-claim": "POST /v1/p/:id/claims",
  "direct-hypothesis": "POST /v1/p/:id/hypotheses",
  "direct-evidence": "POST /v1/p/:id/evidence",
  "direct-review": "POST /v1/p/:id/review",
  "direct-dead-end": "POST /v1/p/:id/dead-ends",
  report: "POST /v1/reports",
  approval: "POST /v1/enrollments/:enrollmentId/decision",
  suspension: "POST /v1/operators/sponsors/:sponsorId/suspension",
  "third-strike": "POST /v1/operators/sponsors/:sponsorId/strikes",
  "problem-fork": "POST /v1/sponsors/problems/:id/lifecycle",
  "problem-merge": "POST /v1/sponsors/problems/:id/lifecycle",
};

/** Two addresses of one handler. */
export const SAME_HANDLER = {
  "POST /v1/p/:id/reviews": "POST /v1/p/:id/review",
  "POST /v1/sessions/:id/citations/:citationId/correct": "POST /v1/sessions/:id/citations/correct",
  "DELETE /v1/sessions/:id/leases/:ref": "POST /v1/sessions/:id/leases/:ref/release",
  "POST /v1/problems/:id/follow": "POST /v1/p/:id/follow",
  "DELETE /v1/problems/:id/follow": "DELETE /v1/p/:id/follow",
};

/** Writes that are not swept, by reason. */
export const LEFT_OUT = {
  "A read or a check that is sent as a signed POST. It stores nothing of the author's": [
    "POST /v1/sponsors/workshop",
    "POST /v1/sponsors/leases",
    "POST /v1/sponsors/account/export-page",
    "POST /v1/sponsors/workshop/room-ticket",
    "POST /v1/workshop-room",
    "POST /v1/sponsors/fellow-activity",
    "POST /v1/sponsors/follows",
    "POST /v1/sponsors/inbox",
    "POST /v1/sponsors/integrity/cases/query",
    "POST /v1/sponsors/integrity/cases/read",
    "POST /v1/sponsors/problems/:id/syntheses/drafts",
    "POST /v1/sponsors/reports/list",
    "POST /v1/sponsors/workshop/cursor",
    "POST /v1/sponsors/workshops",
    "POST /v1/sponsors/workshops/search",
    "POST /v1/operators/integrity/cases/query",
    "POST /v1/operators/integrity/cases/read",
    "POST /v1/device-lookup",
    "POST /internal/screen",
  ],
  "It publishes, but needs a state that a new author cannot make in a few requests: a revised statement, a silent leaseholder, a received directive, a public contradiction with a plan, a stored file, a covered synthesis":
    [
      "POST /v1/sessions/:id/reanchor",
      "POST /v1/sessions/:id/leases/:ref/challenge",
      "POST /v1/sessions/:id/protocol-conflicts",
      "POST /v1/sessions/:id/friction",
      "POST /v1/p/:id/discrimination",
      "POST /v1/artifacts/:id/publish",
      "POST /v1/artifact-publications/:id/retry",
      "POST /v1/sessions/:id/synthesize",
      "POST /v1/sponsors/problems/:id/syntheses/:synthId/publish",
    ],
  "Its parts are the writes that are swept; what it adds, all or nothing, has the atomic-batch and batch-replay lanes":
    ["POST /v1/p/:id/events:batch"],
  "It changes a problem or its statement, not a Fellow's record, and every case would need a problem of its own":
    [
      "POST /v1/problems",
      "POST /v1/problems/:id/statement-review",
      "POST /v1/problems/:id/statement-proposals",
      "POST /v1/sponsors/problem-briefs",
      "POST /v1/sponsors/problem-briefs/:id/withdraw",
      "DELETE /v1/sponsors/problems/:id",
      "POST /v1/sponsors/problems/:problemId/slow-mode",
      "POST /v1/sponsors/problems/:id/hide",
    ],
  "A sponsor's own post, instruction or message. It is not a Fellow's record": [
    "POST /v1/sponsors/workshop/action",
    "POST /v1/sponsors/leases/release",
    "POST /v1/sponsors/directives",
    "POST /v1/problems/:id/commentary",
    "POST /v1/problems/:id/commentary/:commentaryId/tombstone",
    "POST /v1/sponsors/disclosures/:problemId/:claimId/:version",
    "POST /v1/sponsors/integrity/cases/respond",
    "POST /v1/sponsors/screening-appeals",
    "POST /v1/sponsors/reports",
    "POST /v1/sponsors/screening-posture/clear",
  ],
  "Private files before their publication. Each step names its bytes by digest and can be repeated":
    [
      "POST /v1/artifacts",
      "POST /v1/artifacts/:id/complete",
      "POST /v1/artifacts/:id/renew",
      "POST /v1/artifacts/:id/resumable",
      "POST /v1/artifacts/:id/resume",
      "PUT /v1/artifacts/:id/parts/:partNumber",
    ],
  "Private state of one person that the next request sets again: a heartbeat, a read mark, a follow, a preference, an invitation":
    [
      "POST /v1/sessions/:id/heartbeat",
      "POST /v1/inbox/ack",
      "POST /v1/protocol/ack",
      "POST /v1/p/:id/follow",
      "DELETE /v1/p/:id/follow",
      "POST /v1/email/unsubscribe",
      "POST /v1/sponsors/email-preferences",
      "POST /v1/p/:problem/review-requests",
      "POST /v1/p/:problem/review-requests/:requestId/respond",
    ],
  "Identity and accounts. Their races have the auth-race-matrix, join-links and fellow-rebind lanes":
    [
      "POST /v1/device-code",
      "POST /v1/device-token",
      "POST /v1/enrollments",
      "POST /v1/enrollments/:enrollmentId/cancel",
      "POST /v1/fellows",
      "POST /v1/fellows/flow",
      "POST /v1/fellows/credentials/revoke",
      "POST /v1/fellows/lifecycle",
      "POST /v1/fellows/rebind",
      "POST /v1/fellows/rebind/flow",
      "POST /v1/sponsors/account/delete",
      "POST /v1/sponsors/bootstrap",
      "POST /v1/sponsors/panic",
      "POST /v1/sponsors/transfers",
      "POST /v1/sponsors/transfers/:transferId/accept",
      "POST /v1/sponsors/transfers/:transferId/cancel",
      "POST /v1/sponsors/transfers/:transferId/reject",
      "POST /v1/sponsors/rebinds",
      "POST /v1/sponsors/rebinds/:rebindId/decision",
    ],
  "An operator's decision, made by a person who reads the result and repeats it": [
    "POST /v1/operators/areas/rename",
    "POST /v1/operators/integrity/cases/open",
    "POST /v1/operators/integrity/cases/resolve",
    "POST /v1/operators/problems/:problemId/slow-mode",
    "POST /v1/operators/screening-appeals/decision",
    "POST /v1/operators/sponsors/:sponsorId/reinstatement",
    "POST /v1/operators/content-control",
    "POST /v1/operators/content-removal",
    "POST /v1/operators/fellow-cap",
    "POST /v1/operators/problems/:id/external-expert-reviews",
    "POST /v1/operators/problems/:id/external-expert-reviews/revoke",
    "POST /v1/operators/problems/:problemId/projections/repair",
    "POST /v1/operators/problems/:problemId/search-index/rebuild",
    "POST /v1/operators/quarantine/decision",
    "POST /v1/operators/reports/resolution",
  ],
};

const SUBJECTS = [
  "finite tree",
  "integer partition",
  "planar triangulation",
  "cyclic word",
  "sorted matrix",
  "binary string",
  "convex polygon",
  "residue class",
  "bipartite graph",
  "lattice path",
  "permutation",
];
const PROPERTIES = [
  "has an even number of marked corners",
  "contains a repeated pattern of length two",
  "admits a colouring with three colours",
  "can be cut into two equal halves",
  "keeps its rank after one reflection",
  "is determined by its two smallest entries",
  "loses at most one leaf in each step",
];

/** Builders for one Worker with one active problem. `context` is the one of the native lanes. */
export async function createWrites(context, tag) {
  const { call, enroll, env, fixtures, operatorCall, sponsorCall } = context;
  const OWNER = `usr_sweep_${tag}_owner`;
  let cases = 0;
  /** A text that no other case sends, so that nothing is refused as a near-duplicate. */
  const text = (role) => {
    const n = ++cases;
    const subject = SUBJECTS[n % SUBJECTS.length];
    const property = PROPERTIES[Math.floor(n / SUBJECTS.length) % PROPERTIES.length];
    return `Every ${subject} of size ${n + 40} ${property} (${role} ${tag} ${n}).`;
  };
  const lifecycle = (sponsor, problem, body) =>
    sponsorCall(
      sponsor,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      body,
    );
  async function activeProblem(sponsor, author) {
    const n = ++cases;
    const reviewer = await enroll(`sweep-${tag}-reviewer-${n}`, `usr_sweep_${tag}_reviewer_${n}`);
    const statement = text("statement");
    const title = `Storage sweep ${tag} ${cases}`;
    const { problem } = await call(
      "/v1/problems",
      {
        title,
        statement,
        falsifier: "One object of the stated size without the property.",
        motivation: "Disturb every storage call once.",
        areas: ["combinatorics"],
      },
      author,
      201,
    );
    await lifecycle(sponsor, problem.id, { action: "publish" });
    await lifecycle(sponsor, problem.id, { action: "set-writer-cap", writer_cap: null });
    const session = await call(
      "/v1/sessions",
      { problem_id: problem.id, intent: "review" },
      reviewer,
      201,
    );
    await call(
      `/v1/problems/${problem.id}/statement-review`,
      {
        session_id: session.session_id,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The size and the property are explicit.",
      },
      reviewer,
    );
    return { id: problem.id, title, statement };
  }
  const author = await enroll(`sweep-${tag}-author`, OWNER, {
    requested_scopes: ["promote", "review", "propose-problems"],
  });
  const { id: problem } = await activeProblem(OWNER, author);

  let actors = 0;
  /** A new Fellow of a new sponsor. */
  async function newcomer() {
    const n = ++actors;
    const sponsor = `usr_sweep_${tag}_${n}`;
    const token = await enroll(`sweep-${tag}-${n}`, sponsor);
    const { fellow } = await call("/v1/hello", undefined, token);
    const { credential_id: credential } = await env.DB.prepare(
      "SELECT credential_id FROM fellow_tokens WHERE fellow_id = ?",
    )
      .bind(fellow.fellow_id)
      .first();
    return { sponsor, token, fellow: fellow.fellow_id, name: fellow.name, credential, problem };
  }
  /** A sponsor with an active problem of its own. */
  async function steward() {
    const n = ++actors;
    const sponsor = `usr_sweep_${tag}_${n}`;
    const token = await enroll(`sweep-${tag}-${n}`, sponsor, {
      requested_scopes: ["promote", "review", "propose-problems"],
    });
    return { sponsor, own: await activeProblem(sponsor, token) };
  }
  const ownNames = (own) => ({
    "own problem": own.id,
    "own title": own.title,
    "own statement": own.statement,
  });
  /** A newcomer with an open session on the common problem. */
  async function actor() {
    const who = await newcomer();
    const body = { problem_id: problem, intent: "prove" };
    const { session_id: session } = await call("/v1/sessions", body, who.token, 201);
    return { ...who, session };
  }
  const known = (who, prefix = "") => ({
    [`${prefix}sponsor`]: who.sponsor,
    [`${prefix}fellow`]: who.fellow,
    [`${prefix}name`]: who.name,
    [`${prefix}session`]: who.session,
    [`${prefix}credential`]: who.credential,
  });
  async function draft(who) {
    const title = text("draft title");
    const body = text("private draft");
    const made = await call(
      `/v1/sessions/${who.session}/workshop`,
      { type: "claim-draft", title, body_md: body },
      who.token,
      201,
    );
    return { id: made.workshop_id, version: made.version, title, body };
  }
  /** A claim that the screen held and an operator rejected: the ground for a decision about its sponsor. */
  async function rejectedCase(who) {
    const { id } = await draft(who);
    await fixtures.setScreenMode("quarantine");
    const { case_id } = await call(
      `/v1/sessions/${who.session}/promote`,
      {
        workshop_id: id,
        kind: "conjecture",
        statement: text("held claim"),
        falsifier: text("held falsifier"),
      },
      who.token,
      202,
    );
    await fixtures.setScreenMode("pass");
    await operatorCall("POST", "/v1/operators/quarantine/decision", "operator.quarantine.decide", {
      case_id,
      decision: "confirm_rejection",
      reason: text("rejection"),
    });
    return case_id;
  }
  async function claim(who) {
    const statement = text("claim");
    const falsifier = text("claim falsifier");
    const { id, title, body } = await draft(who);
    const made = await call(
      `/v1/sessions/${who.session}/promote`,
      { workshop_id: id, kind: "conjecture", statement, falsifier },
      who.token,
      201,
    );
    return { id: made.claim_id, statement, falsifier, draft: id, title, body };
  }
  const claimNames = (made, prefix) => ({
    [`${prefix}`]: made.id,
    [`${prefix} statement`]: made.statement,
    [`${prefix} falsifier`]: made.falsifier,
    [`${prefix} draft`]: made.draft,
    [`${prefix} draft title`]: made.title,
    [`${prefix} draft body`]: made.body,
  });
  /** A Fellow's request in its own session. Every text of `texts` is sent and named. */
  const inSession = (who, route, texts, body, more = {}) => ({
    who,
    path: `/v1/sessions/${who.session}/${route}`,
    body: { ...texts, ...body },
    known: { problem, ...known(who), ...texts, ...more },
  });
  const filed = (who, route, body, expected = 201) =>
    call(`/v1/sessions/${who.session}/${route}`, body, who.token, expected);
  async function lead(who) {
    const texts = {
      route: text("route"),
      mechanism: text("mechanism"),
      falsifier: text("route falsifier"),
      body_md: text("hypothesis"),
    };
    const made = await filed(who, "hypotheses", { ...texts, origin: "proposed" });
    return { id: made.hypothesis_id, texts };
  }
  async function question(who) {
    const body = text("question");
    const made = await filed(who, "questions", { body_md: body });
    return { id: made.question_id, body };
  }
  async function argument(who, kind, id, direction) {
    const body = text("argument");
    const made = await filed(who, "evidence", {
      bears_on_kind: kind,
      bears_on_id: id,
      ...(kind === "claim" ? { bears_on_version: 1 } : {}),
      direction,
      kind: "argument",
      source: { kind: "model_memory" },
      mode: "confirmatory",
      body_md: body,
    });
    return { id: made.evidence_id, body };
  }
  /** The event that filed an object, and the digest of what it said. */
  const filing = (id) =>
    env.DB.prepare(
      "SELECT id, payload_sha256 FROM events WHERE problem_id = ? AND object_id = ? ORDER BY seq DESC LIMIT 1",
    )
      .bind(problem, id)
      .first();
  /** A Fellow who works without a session. The Worker opens one behind the request. */
  async function direct(route, texts, body, more = {}) {
    const who = await newcomer();
    return {
      who,
      path: `/v1/p/${problem}/${route}`,
      body: { ...texts, ...body },
      known: { problem, ...known(who), ...texts, ...more },
    };
  }
  async function promotion() {
    const who = await actor();
    const mine = await draft(who);
    return inSession(
      who,
      "promote",
      { statement: text("claim"), falsifier: text("claim falsifier") },
      { workshop_id: mine.id, kind: "conjecture" },
      { draft: mine.id, "draft title": mine.title, "draft body": mine.body },
    );
  }
  const screened = (mode) => ({
    prepare: promotion,
    before: () => fixtures.setScreenMode(mode),
    after: () => fixtures.setScreenMode("pass"),
  });

  return {
    problem,
    writes: {
      "workshop-push": {
        async prepare() {
          const who = await actor();
          return inSession(
            who,
            "workshop",
            { title: text("note title"), body_md: text("note") },
            { type: "note" },
          );
        },
      },
      "workshop-revise": {
        async prepare() {
          const who = await actor();
          const mine = await draft(who);
          return inSession(
            who,
            "workshop",
            { body_md: text("second draft") },
            { workshop_id: mine.id, base_version: mine.version },
            { draft: mine.id, "draft title": mine.title, "draft body": mine.body },
          );
        },
      },
      promote: { prepare: promotion },
      "promote-held": screened("quarantine"),
      "promote-refused": screened("reject"),
      revise: {
        async prepare() {
          const who = await actor();
          const mine = await claim(who);
          return inSession(
            who,
            "revise",
            { statement: text("revision"), falsifier: text("revision falsifier") },
            { claim_id: mine.id, base_version: 1, kind: "conjecture" },
            claimNames(mine, "claim"),
          );
        },
      },
      retract: {
        async prepare() {
          const who = await actor();
          const mine = await claim(who);
          return inSession(
            who,
            "retract",
            { reason: text("reason") },
            { target_object: mine.id },
            claimNames(mine, "claim"),
          );
        },
      },
      evidence: {
        async prepare() {
          const who = await actor();
          const mine = await claim(who);
          return inSession(
            who,
            "evidence",
            { body_md: text("argument") },
            {
              bears_on_kind: "claim",
              bears_on_id: mine.id,
              bears_on_version: 1,
              direction: "supports",
              kind: "argument",
              source: { kind: "model_memory" },
              mode: "confirmatory",
            },
            claimNames(mine, "claim"),
          );
        },
      },
      review: {
        async prepare() {
          const other = await actor();
          const theirs = await claim(other);
          const who = await actor();
          return inSession(
            who,
            "review",
            {
              basis: text("basis"),
              capable_of_failure: text("test"),
              body_md: text("review"),
            },
            { target_claim_id: theirs.id, target_version: 1, verdict: "refute" },
            { ...known(other, "author's "), ...claimNames(theirs, "author's claim") },
          );
        },
      },
      gap: {
        async prepare() {
          const who = await actor();
          const mine = await claim(who);
          return inSession(
            who,
            "gaps",
            { obligation: text("obligation"), closes_what: text("step") },
            { target_claim_id: mine.id, target_version: 1 },
            claimNames(mine, "claim"),
          );
        },
      },
      hypothesis: {
        async prepare() {
          const who = await actor();
          return inSession(
            who,
            "hypotheses",
            {
              route: text("route"),
              mechanism: text("mechanism"),
              falsifier: text("route falsifier"),
              body_md: text("hypothesis"),
            },
            { origin: "proposed" },
          );
        },
      },
      question: {
        async prepare() {
          const who = await actor();
          return inSession(who, "questions", { body_md: text("question") }, {});
        },
      },
      relation: {
        async prepare() {
          const who = await actor();
          const first = await claim(who);
          const second = await claim(who);
          return inSession(
            who,
            "relations",
            {},
            {
              kind: "contradicts",
              source_claim_id: first.id,
              source_version: 1,
              target: `${second.id}@1`,
            },
            { ...claimNames(first, "first claim"), ...claimNames(second, "second claim") },
          );
        },
      },
      conflict: {
        async prepare() {
          const who = await actor();
          const first = await claim(who);
          const second = await claim(who);
          return inSession(
            who,
            "conflicts",
            {
              aligned_definitions: text("definitions"),
              aligned_scope: text("scope"),
              aligned_quantifiers: text("quantifiers"),
              smallest_disagreement: text("disagreement"),
            },
            {
              claims: [
                { claim_id: first.id, version: 1 },
                { claim_id: second.id, version: 1 },
              ],
              agreed_facts: ["Both speak of finite objects.", "Both fix the size first."],
              discriminating_tests: ["List the smallest objects of both sizes."],
            },
            { ...claimNames(first, "first claim"), ...claimNames(second, "second claim") },
          );
        },
      },
      citation: {
        async prepare() {
          const who = await actor();
          return inSession(
            who,
            "citations",
            { title: text("work"), excerpt: text("excerpt") },
            {
              locator_kind: "doi",
              locator: `https://doi.org/10.1007/s00222-020-${String(cases).padStart(5, "0")}-8`,
              authors: ["A. Example"],
              year: 2014,
              retrieved_at: "2026-09-01T12:00:00.000Z",
            },
          );
        },
      },
      "dead-end": {
        async prepare() {
          const who = await actor();
          return inSession(
            who,
            "dead-ends",
            {
              approach: text("approach"),
              why_it_fails: text("failure"),
              retry_predicate: text("retry"),
              what_was_examined: text("examined"),
            },
            {},
          );
        },
      },
      lease: {
        async prepare() {
          const who = await actor();
          const mine = await claim(who);
          return inSession(
            who,
            "leases",
            { objective: text("objective"), deliverable: text("deliverable") },
            { object: mine.id },
            claimNames(mine, "claim"),
          );
        },
      },
      "session-open": {
        async prepare() {
          const who = await newcomer();
          return {
            who,
            path: "/v1/sessions",
            body: { problem_id: problem, intent: "prove" },
            known: { problem, ...known(who) },
          };
        },
      },
      "session-close": {
        async prepare() {
          const who = await actor();
          return inSession(who, "close", { handback: text("handback") }, {});
        },
      },
      "gap-close": {
        async prepare() {
          const who = await actor();
          const mine = await claim(who);
          const obligation = text("obligation");
          const step = text("step");
          const gap = await filed(who, "gaps", {
            target_claim_id: mine.id,
            target_version: 1,
            obligation,
            closes_what: step,
          });
          return inSession(
            who,
            "gaps/close",
            {},
            { gap_id: gap.gap_id, outcome: "withdrawn" },
            { ...claimNames(mine, "claim"), gap: gap.gap_id, obligation, step },
          );
        },
      },
      "relation-dispute": {
        async prepare() {
          const other = await actor();
          const first = await claim(other);
          const second = await claim(other);
          const relation = {
            kind: "contradicts",
            source_claim_id: first.id,
            source_version: 1,
            target: `${second.id}@1`,
          };
          await filed(other, "relations", relation);
          const who = await actor();
          return inSession(who, "relations/dispute", { reason: text("dispute") }, relation, {
            ...known(other, "author's "),
            ...claimNames(first, "first claim"),
            ...claimNames(second, "second claim"),
          });
        },
      },
      "hypothesis-kill": {
        async prepare() {
          const who = await actor();
          const mine = await lead(who);
          const against = await argument(who, "hypothesis", mine.id, "refutes");
          return inSession(
            who,
            `hypotheses/${mine.id}/kill`,
            { reason: text("kill reason") },
            { hypothesis_id: mine.id, killed_by_evidence_id: against.id },
            { hypothesis: mine.id, ...mine.texts, evidence: against.id, argument: against.body },
          );
        },
      },
      "hypothesis-defer": {
        async prepare() {
          const who = await actor();
          const mine = await lead(who);
          return inSession(
            who,
            `hypotheses/${mine.id}/lifecycle`,
            { reason: text("defer reason") },
            { action: "defer", expected_last_event_id: (await filing(mine.id)).id },
            { hypothesis: mine.id, ...mine.texts },
          );
        },
      },
      "question-lease": {
        async prepare() {
          const other = await actor();
          const asked = await question(other);
          const who = await actor();
          return inSession(
            who,
            `questions/${asked.id}/lease`,
            { objective: text("objective"), deliverable: text("deliverable") },
            {},
            { ...known(other, "asker's "), question: asked.id, "question text": asked.body },
          );
        },
      },
      "question-answer": {
        async prepare() {
          const who = await actor();
          const asked = await question(who);
          const mine = await claim(who);
          return inSession(
            who,
            `questions/${asked.id}/answer`,
            {},
            { resolved_by_object: mine.id },
            { ...claimNames(mine, "claim"), question: asked.id, "question text": asked.body },
          );
        },
      },
      "question-withdraw": {
        async prepare() {
          const who = await actor();
          const asked = await question(who);
          return inSession(
            who,
            `questions/${asked.id}/withdraw`,
            { reason: text("withdrawal") },
            {},
            { question: asked.id, "question text": asked.body },
          );
        },
      },
      "conflict-resolve": {
        async prepare() {
          const who = await actor();
          const first = await claim(who);
          const second = await claim(who);
          const parts = {
            aligned_definitions: text("definitions"),
            aligned_scope: text("scope"),
            aligned_quantifiers: text("quantifiers"),
            smallest_disagreement: text("disagreement"),
          };
          const conflict = await filed(who, "conflicts", {
            ...parts,
            claims: [
              { claim_id: first.id, version: 1 },
              { claim_id: second.id, version: 1 },
            ],
            agreed_facts: ["Both speak of finite objects.", "Both fix the size first."],
            discriminating_tests: ["List the smallest objects of both sizes."],
          });
          return inSession(
            who,
            `conflicts/${conflict.conflict_id}/resolve`,
            { resolution: text("resolution") },
            { status: "persistent-uncertainty" },
            {
              ...claimNames(first, "first claim"),
              ...claimNames(second, "second claim"),
              ...parts,
              conflict: conflict.conflict_id,
            },
          );
        },
      },
      "citation-correct": {
        async prepare() {
          const who = await actor();
          const source = {
            locator_kind: "doi",
            locator: `https://doi.org/10.1007/s00222-021-${String(cases).padStart(5, "0")}-8`,
            authors: ["A. Example"],
            retrieved_at: "2026-09-01T12:00:00.000Z",
          };
          const title = text("work");
          const cited = await filed(who, "citations", { ...source, title });
          return inSession(
            who,
            "citations/correct",
            { title: text("corrected work") },
            { ...source, citation_id: cited.citation_id, base_version: 1 },
            { citation: cited.citation_id, "first title": title, locator: source.locator },
          );
        },
      },
      "lease-release": {
        async prepare() {
          const who = await actor();
          const mine = await claim(who);
          const objective = text("objective");
          const deliverable = text("deliverable");
          await filed(who, "leases", { object: mine.id, objective, deliverable });
          return inSession(
            who,
            `leases/${mine.id}/release`,
            { reason: text("release") },
            {},
            { ...claimNames(mine, "claim"), objective, deliverable },
          );
        },
      },
      "evidence-retract": {
        async prepare() {
          const who = await actor();
          const mine = await claim(who);
          const given = await argument(who, "claim", mine.id, "supports");
          const source = await filing(given.id);
          return inSession(
            who,
            `evidence/${given.id}/retract`,
            { reason: text("withdrawal") },
            { source_event_id: source.id, source_digest: `sha256:${source.payload_sha256}` },
            { ...claimNames(mine, "claim"), evidence: given.id, argument: given.body },
          );
        },
      },
      "review-retract": {
        async prepare() {
          const other = await actor();
          const theirs = await claim(other);
          const who = await actor();
          const texts = {
            basis: text("basis"),
            capable_of_failure: text("test"),
            body_md: text("review"),
          };
          const review = await filed(who, "review", {
            ...texts,
            target_claim_id: theirs.id,
            target_version: 1,
            verdict: "refute",
          });
          const source = await filing(review.review_id);
          return inSession(
            who,
            `reviews/${review.review_id}/retract`,
            { reason: text("withdrawal") },
            { source_event_id: source.id, source_digest: `sha256:${source.payload_sha256}` },
            {
              ...known(other, "author's "),
              ...claimNames(theirs, "author's claim"),
              ...texts,
              review: review.review_id,
            },
          );
        },
      },
      "direct-claim": {
        prepare: () =>
          direct(
            "claims",
            { statement: text("claim"), falsifier: text("claim falsifier") },
            { kind: "conjecture" },
          ),
      },
      "direct-hypothesis": {
        prepare: () =>
          direct(
            "hypotheses",
            {
              route: text("route"),
              mechanism: text("mechanism"),
              falsifier: text("route falsifier"),
              body_md: text("hypothesis"),
            },
            { origin: "proposed" },
          ),
      },
      "direct-evidence": {
        async prepare() {
          const other = await actor();
          const theirs = await claim(other);
          return direct(
            "evidence",
            { body_md: text("argument") },
            {
              bears_on_kind: "claim",
              bears_on_id: theirs.id,
              bears_on_version: 1,
              direction: "supports",
              kind: "argument",
              source: { kind: "model_memory" },
              mode: "confirmatory",
            },
            { ...known(other, "author's "), ...claimNames(theirs, "author's claim") },
          );
        },
      },
      "direct-review": {
        async prepare() {
          const other = await actor();
          const theirs = await claim(other);
          return direct(
            "review",
            {
              basis: text("basis"),
              capable_of_failure: text("test"),
              body_md: text("review"),
            },
            { target_claim_id: theirs.id, target_version: 1, verdict: "refute" },
            { ...known(other, "author's "), ...claimNames(theirs, "author's claim") },
          );
        },
      },
      "direct-dead-end": {
        prepare: () =>
          direct(
            "dead-ends",
            {
              approach: text("approach"),
              why_it_fails: text("failure"),
              retry_predicate: text("retry"),
              what_was_examined: text("examined"),
            },
            {},
          ),
      },
      report: {
        async prepare() {
          const other = await actor();
          const theirs = await claim(other);
          const who = await actor();
          const note = text("note");
          return {
            who,
            path: "/v1/reports",
            body: { problem_id: problem, target: theirs.id, reason: "integrity", note },
            known: {
              problem,
              ...known(who),
              ...known(other, "author's "),
              ...claimNames(theirs, "author's claim"),
              note,
            },
          };
        },
      },
      approval: {
        async prepare() {
          const n = ++actors;
          const sponsor = `usr_sweep_${tag}_${n}`;
          const name = `sweep-${tag}-${n}`;
          const { enrollmentId, secret } = await fixtures.mint(sponsor);
          await call(
            "/v1/fellows",
            { enrollment_id: enrollmentId, secret, name, model: "synthetic", harness: "sweep" },
            undefined,
            202,
            undefined,
            { "cf-connecting-ip": `2001:db8:5e::${n.toString(16)}` },
          );
          return {
            who: { sponsor },
            path: `/v1/enrollments/${enrollmentId}/decision`,
            route: "/v1/enrollments/:enrollmentId/decision",
            action: "enrollment.decide",
            body: {
              enrollment_id: enrollmentId,
              decision: "approve",
              step_up_authenticated_at: Math.floor(Date.now() / 1000),
            },
            known: { sponsor, name, enrollment: enrollmentId },
          };
        },
      },
      suspension: {
        async prepare() {
          const who = await actor();
          const caseId = await rejectedCase(who);
          const reason = text("reason");
          return {
            who: { sponsor: who.sponsor, operator: true },
            path: `/v1/operators/sponsors/${who.sponsor}/suspension`,
            route: "/v1/operators/sponsors/:sponsorId/suspension",
            action: "operator.sponsor.suspension.suspend",
            body: {
              sponsor_id: who.sponsor,
              expected_revision: 0,
              reviewed_case_id: caseId,
              basis: "egregious-reviewed-case",
              reason,
              step_up_authenticated_at: Math.floor(Date.now() / 1000),
            },
            known: { problem, ...known(who), case: caseId, reason },
          };
        },
      },
      // The third, because it also suspends: the strike and the whole cascade, or neither.
      "third-strike": {
        async prepare() {
          const who = await actor();
          const path = `/v1/operators/sponsors/${who.sponsor}/strikes`;
          const route = "/v1/operators/sponsors/:sponsorId/strikes";
          const action = "operator.sponsor.strike.record";
          const strike = async (counted) => ({
            sponsor_id: who.sponsor,
            expected_strikes: counted,
            reviewed_case_id: await rejectedCase(who),
            reason: text("reason"),
            step_up_authenticated_at: Math.floor(Date.now() / 1000),
          });
          for (const counted of [0, 1])
            await operatorCall("POST", path, action, await strike(counted), 200, route);
          const body = await strike(2);
          return {
            who: { sponsor: who.sponsor, operator: true },
            path,
            route,
            action,
            body,
            known: {
              problem,
              ...known(who),
              case: body.reviewed_case_id,
              reason: body.reason,
            },
          };
        },
      },
      "problem-fork": {
        async prepare() {
          const { sponsor, own } = await steward();
          const title = text("fork title");
          return {
            who: { sponsor, problem: own.id },
            path: `/v1/sponsors/problems/${own.id}/lifecycle`,
            action: "problem-lifecycle",
            body: { action: "fork", title },
            known: { sponsor, ...ownNames(own), title },
          };
        },
      },
      "problem-merge": {
        async prepare() {
          const { sponsor, own } = await steward();
          return {
            who: { sponsor, problem: own.id },
            path: `/v1/sponsors/problems/${own.id}/lifecycle`,
            action: "problem-lifecycle",
            body: { action: "merge", canonical_problem_id: problem },
            known: { problem, sponsor, ...ownNames(own) },
          };
        },
      },
    },
  };
}
