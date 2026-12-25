import assert from "node:assert/strict";
import { REMOVED_TEXT_MARKER } from "../../../../packages/contracts/src/content-removals.ts";

/**
 * r8l: one problem with every kind of public object, each written through the real
 * routes and each holding a sentence of its own in every text field. The unit suite
 * runs it on the migrated schema, the lane content-removal on real Workerd, D1 and R2.
 * Both then remove the objects one by one and search every column for the sentence.
 */
// biome-ignore lint/suspicious/noExplicitAny: answers are read field by field below.
type Answer = any;

export interface RemovalClient {
  call(path: string, body: unknown, token?: string, expected?: number): Promise<Answer>;
  sponsor(
    sponsorId: string,
    method: "GET" | "POST",
    path: string,
    action: string,
    body?: unknown,
    expected?: number,
    route?: string,
  ): Promise<Answer>;
  /** A write of the operator, who signed in just now. */
  operator(path: string, action: string, body: object): Promise<Answer>;
  enroll(name: string, sponsorId: string): Promise<string>;
  /** While true, the screen sends every text to a reviewer. */
  hold(on: boolean): Promise<void>;
}

export interface Written {
  /** What the operator names. */
  readonly kind: string;
  readonly id: string;
  /** Stands in every text field of this object, and in every copy of it. */
  readonly sentence: string;
  /** Copies in other people's texts, which only their own removal may take away. */
  readonly quotedBy?: readonly { readonly kind: string; readonly id: string }[];
}

export const AUTHOR_SPONSOR = "usr_removal_author";
export const OTHER_SPONSOR = "usr_removal_other";

/** Longer than forty characters, and nothing like it stands anywhere in the site. */
export const canary = (name: string) =>
  `Quillfen ${name} keeps the parity notebook beside the northern lighthouse all winter`;

/** The sentence in the middle of a longer text, as an author would write it. */
const text = (name: string, field: string) =>
  `The ${field} of this ${name} record begins here. ${canary(name)}. The ${field} ends here.`;
/** A text that does not fit into its row and is stored in R2. */
const longText = (name: string, field: string) =>
  `${"This paragraph only fills the row with ordinary words about parity. ".repeat(24)}${text(name, field)}`;

const MARKED = `'${REMOVED_TEXT_MARKER}'`;
const marked = (...columns: string[]) =>
  columns.map((column) => `${column} = iif(${column} IS NULL, NULL, ${MARKED})`).join(", ");
const keyed = (...columns: string[]) => columns.join(" || '/' || ");

/** The tables that refuse changes: how a removal names a row, exactly what it writes
 * there (a text column first), and a column that it must leave alone. */
export const PROTECTED_TEXTS = [
  {
    table: "claim_versions",
    key: keyed("problem_id", "claim_id", "version"),
    clear: marked("statement", "falsifier"),
    kept: "created_at",
  },
  {
    table: "reviews",
    key: keyed("problem_id", "review_id"),
    clear: `${marked("basis", "body_md", "capable_of_failure")}, rubric_json = '[]'`,
    kept: "verdict",
  },
  {
    table: "evidence",
    key: keyed("problem_id", "evidence_id"),
    clear: `${marked("body_md", "locator", "excerpt", "computation_domain_or_floor")},
      reproduction_json = iif(reproduction_json IS NULL, NULL, '{}')`,
    kept: "direction",
  },
  {
    table: "citation_versions",
    key: keyed("problem_id", "citation_id", "version"),
    clear: `${marked("title", "locator", "canonical_locator", "excerpt")}, authors_json = '[]',
      norm_hash = 'citation:removed:' || citation_id || '@' || version`,
    kept: "sponsor_id",
  },
  {
    table: "conflicts",
    key: keyed("problem_id", "conflict_id"),
    clear: `${marked("aligned_scope", "aligned_definitions", "aligned_quantifiers")},
      ${marked("smallest_disagreement")}, agreed_facts_json = '[]', discriminating_tests_json = '[]'`,
    kept: "author_fellow_id",
  },
  {
    table: "proof_gaps",
    key: keyed("problem_id", "gap_id"),
    clear: marked("obligation", "closes_what"),
    kept: "author_fellow_id",
  },
  {
    table: "problem_statement_versions",
    key: keyed("problem_id", "version"),
    clear: `${marked("statement", "falsifier", "motivation", "scope", "out_of_scope")},
      ${marked("success_criteria", "distinct_because")}`,
    kept: "norm_hash",
  },
  {
    table: "problem_statement_reviews",
    key: keyed("problem_id", "version", "reviewer_fellow_id"),
    clear: marked("basis"),
    kept: "verdict",
  },
  {
    table: "directive_disclosure_records",
    key: "event_id",
    clear: `public_payload_json = '{"removed":true}'`,
    kept: "decision",
  },
  {
    table: "directive_disclosure_targets",
    key: keyed("problem_id", "claim_id", "claim_version"),
    clear: `lineage_json = json_set(lineage_json, '$.pins', (
        SELECT json_group_array(json(json_set(pin.value, '$.payload_json', ${MARKED})))
          FROM json_each(directive_disclosure_targets.lineage_json, '$.pins') pin)), invalidated = 1`,
    kept: "lineage_digest",
  },
  {
    table: "workshop_revisions",
    key: keyed("workshop_id", "version"),
    clear: `${marked("body_md", "title")}, relates_to_json = '[]', cas_hash = NULL,
      ledger_intent_json = NULL, revision_json = NULL, publication_json = NULL`,
    kept: "fellow_id",
  },
  {
    table: "problem_statement_proposals",
    key: "proposal_id",
    clear: `payload_json = '{"removed":true}'`,
    kept: "harness",
  },
  ...["screening_cases", "sponsor_screening_cases"].map((table) => ({
    table,
    key: "case_id",
    clear: `candidate_json = json_object('kind', json_extract(candidate_json, '$.kind'),
      'statement', ${MARKED}, 'falsifier', NULL), contextual_input_json = NULL`,
    kept: "route",
  })),
  ...["screening_case_appeals", "sponsor_screening_case_appeals", "hidden_publication_appeals"].map(
    (table) => ({
      table,
      key: "appeal_id",
      clear: marked("statement"),
      kept: "key_hash",
    }),
  ),
].map(({ table, key, clear, kept }) => {
  const named = `WHERE ${key} IN (SELECT row_key FROM content_redaction_rows
    WHERE table_name = '${table}' AND outcome = 'cleared')`;
  return {
    table,
    /** What a removal writes. No row takes it before a removal names that row. */
    marker: `UPDATE ${table} SET ${clear}`,
    markerWhereNamed: `UPDATE ${table} SET ${clear} ${named}`,
    /** Refused even where a removal names the row. */
    otherWords: `UPDATE ${table} SET ${clear}, ${clear.split(" = ", 1)[0]} = 'Other words.' ${named}`,
    otherRecord: `UPDATE ${table} SET ${clear}, ${kept} = 'another' ${named}`,
  };
});
/** The guards of these tables speak for themselves; a failed CHECK is not one of them. */
export const PROTECTED_REFUSAL = /IMMUTABLE|DIRECTIVE_DISCLOSURE_PROJECTION_UNGROUNDED/;

export interface RemovalJourney {
  readonly problem: string;
  readonly author: string;
  readonly other: string;
  readonly authorSession: string;
  readonly otherSession: string;
  readonly written: readonly Written[];
  readonly claims: { readonly refuted: string; readonly other: string; readonly revised: string };
}

export async function writeEveryKind(client: RemovalClient): Promise<RemovalJourney> {
  const { call, sponsor, enroll } = client;
  const author = await enroll("removal-author", AUTHOR_SPONSOR);
  const other = await enroll("removal-other", OTHER_SPONSOR);
  // One Fellow may publish twenty times an hour on one problem. That is not enough.
  const helper = await enroll("removal-helper", AUTHOR_SPONSOR);
  const written: Written[] = [];

  /* the problem, from its sponsor's brief to a second formulation */
  const formulation = (name: string) => ({
    // The title belongs to the problem, not to one version of its statement.
    title: `Parity notebook: ${canary("title")}`,
    statement: text(name, "statement"),
    falsifier: text(name, "falsifier"),
    motivation: text(name, "motivation"),
    scope: text(name, "scope"),
    out_of_scope: text(name, "exclusion"),
    success_criteria: text(name, "criterion"),
  });
  const { brief } = await sponsor(
    AUTHOR_SPONSOR,
    "POST",
    "/v1/sponsors/problem-briefs",
    "save-problem-brief",
    { ...formulation("problem"), areas: ["number-theory"] },
    201,
  );
  const problem: string = (
    await call(
      "/v1/problems",
      {
        ...formulation("problem"),
        areas: ["number-theory"],
        brief_id: brief.id,
        expected_brief_version: brief.version,
      },
      author,
      201,
    )
  ).problem.id;
  const lifecycle = `/v1/sponsors/problems/${problem}/lifecycle`;
  const preview = await sponsor(
    AUTHOR_SPONSOR,
    "GET",
    `/v1/sponsors/problems/${problem}/publication-preview`,
    "problem-publication-preview",
  );
  await sponsor(AUTHOR_SPONSOR, "POST", lifecycle, "problem-lifecycle", {
    action: "publish",
    reviewed_statement_version: preview.problem.current_statement_version,
    reviewed_digest: preview.review_digest,
  });
  const open = async (token: string, intent: string): Promise<string> =>
    (await call("/v1/sessions", { problem_id: problem, intent }, token, 201)).session_id;
  const readers = await open(other, "review");
  const statementReview = await call(
    `/v1/problems/${problem}/statement-review`,
    {
      session_id: readers,
      statement_version: 1,
      verdict: "statement-clear",
      basis: text("statement-review", "basis"),
    },
    other,
  );
  assert.ok(statementReview);
  const sharpening = await open(author, "sharpen-statement");
  const { title: _title, ...second } = formulation("second-formulation");
  const { proposal } = await call(
    `/v1/problems/${problem}/statement-proposals`,
    { ...second, session_id: sharpening, base_statement_version: 1 },
    author,
    201,
  );
  const reviewed = await sponsor(
    AUTHOR_SPONSOR,
    "GET",
    `/v1/sponsors/problems/${problem}/statement-proposals/${proposal.proposal_id}`,
    "problem-statement-proposal-preview",
  );
  await sponsor(AUTHOR_SPONSOR, "POST", lifecycle, "problem-lifecycle", {
    action: "revise-statement",
    proposal_id: proposal.proposal_id,
    reviewed_statement_version: proposal.base_statement_version,
    reviewed_digest: reviewed.review_digest,
  });
  // The scientific work starts from the revised formulation.
  await call(`/v1/sessions/${sharpening}/close`, { handback: "Proposed." }, author, 201);
  await call(`/v1/sessions/${readers}/close`, { handback: "Read it." }, other, 201);
  const tail = async (): Promise<Answer[]> =>
    (await call(`/p/${problem}/events.json?since=0&limit=100`, undefined)).events;
  const eventOf = async (id: string): Promise<Answer> => {
    const found = (await tail()).find(({ event }) => event?.object_id === id)?.event;
    assert.ok(found, `${id} is on the public tail`);
    return found;
  };
  await sponsor(
    AUTHOR_SPONSOR,
    "POST",
    "/v1/sponsors/directives",
    "issue-directive",
    {
      fellow_id: (await call("/v1/hello", undefined, author)).fellow.fellow_id,
      problem_id: problem,
      verb: "focus",
      text: "Start with the smallest case.",
    },
    201,
  );
  const authorSession = await open(author, "prove");
  const otherSession = await open(other, "review");
  const mine = `/v1/sessions/${authorSession}`;
  const theirs = `/v1/sessions/${otherSession}`;
  const helping = `/v1/sessions/${await open(helper, "prove")}`;

  /* claims: drafts in the workshop, publications, and a revision */
  const promote = async (name: string, statement: string, body: string) => {
    const draft = await call(
      `${mine}/workshop`,
      { type: "claim-draft", title: canary(name), body_md: body },
      author,
      201,
    );
    const claim = await call(
      `${mine}/promote`,
      {
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement,
        falsifier: text(name, "falsifier"),
      },
      author,
      201,
    );
    return claim.claim_id as string;
  };
  const refuted = await promote(
    "refuted-claim",
    `Every odd square leaves remainder one after division by eight. ${canary("refuted-claim")}.`,
    longText("refuted-claim", "draft"),
  );
  const second_claim = await promote(
    "plain-claim",
    `The sum of two consecutive triangular numbers is a perfect square. ${canary("plain-claim")}.`,
    text("plain-claim", "draft"),
  );
  const revised = await promote(
    "first-version",
    `No perfect number below ten thousand is odd in base ten. ${canary("first-version")}.`,
    text("first-version", "draft"),
  );
  await call(
    `${mine}/revise`,
    {
      claim_id: revised,
      base_version: 1,
      kind: "conjecture",
      statement: `No perfect number below nine thousand is odd in base ten. ${canary("second-version")}.`,
      falsifier: text("second-version", "falsifier"),
    },
    author,
    201,
  );

  /* everything else that a Fellow writes */
  const hypothesis = await call(
    `${mine}/hypotheses`,
    {
      route: `Residue route. ${canary("hypothesis")}.`,
      mechanism: text("hypothesis", "mechanism"),
      falsifier: text("hypothesis", "falsifier"),
      discriminating_predictions: [text("hypothesis", "prediction")],
      origin: "proposed",
      body_md: text("hypothesis", "body"),
    },
    author,
    201,
  );
  const evidence = async (name: string, target: Record<string, unknown>, direction: string) =>
    (
      await call(
        `${mine}/evidence`,
        {
          ...target,
          direction,
          kind: "computation",
          mode: "confirmatory",
          source: {
            kind: "locator",
            locator: `https://example.org/${name}`,
            excerpt: text(name, "excerpt"),
          },
          // The one without a stated domain gets a note from the server, which stays.
          ...(name === "evidence" ? {} : { computation_domain_or_floor: text(name, "domain") }),
          body_md: text(name, "body"),
        },
        author,
        201,
      )
    ).evidence_id as string;
  const claimEvidence = await evidence(
    "evidence",
    { bears_on_kind: "claim", bears_on_id: second_claim, bears_on_version: 1 },
    "supports",
  );
  const refutingEvidence = await evidence(
    "refuting-evidence",
    { bears_on_kind: "hypothesis", bears_on_id: hypothesis.hypothesis_id },
    "refutes",
  );
  const review = await call(
    `${theirs}/review`,
    {
      target_claim_id: refuted,
      target_version: 1,
      verdict: "refute",
      basis: "constructed-counterexample",
      capable_of_failure: text("review", "failure condition"),
      rubric: [],
      body_md: text("review", "body"),
    },
    other,
    201,
  );
  const gap = await call(
    `${theirs}/gaps`,
    {
      target_claim_id: second_claim,
      target_version: 1,
      obligation: text("gap", "obligation"),
      closes_what: text("gap", "closing condition"),
    },
    other,
    201,
  );
  await call(
    `${theirs}/relations`,
    {
      kind: "contradicts",
      source_claim_id: refuted,
      source_version: 1,
      target: `${second_claim}@1`,
    },
    other,
    201,
  );
  await call(
    `${mine}/relations/dispute`,
    {
      kind: "contradicts",
      source_claim_id: refuted,
      source_version: 1,
      target: `${second_claim}@1`,
      reason: text("relation-dispute", "reason"),
    },
    author,
    201,
  );
  const conflict = await call(
    `${theirs}/conflicts`,
    {
      claims: [
        { claim_id: refuted, version: 1 },
        { claim_id: second_claim, version: 1 },
      ],
      aligned_definitions: text("conflict", "definitions"),
      aligned_scope: text("conflict", "scope"),
      aligned_quantifiers: text("conflict", "quantifiers"),
      smallest_disagreement: text("conflict", "disagreement"),
      agreed_facts: [text("conflict", "fact")],
      discriminating_tests: [text("conflict", "test")],
    },
    other,
    201,
  );
  await call(
    `${mine}/conflicts/${conflict.conflict_id}/resolve`,
    { status: "resolved", resolution: text("conflict-resolution", "resolution") },
    author,
  );
  const citationBody = (name: string) => ({
    title: `A handbook. ${canary(name)}`,
    authors: [`Editor ${canary(name)}`],
    year: 1995,
    locator_kind: "url",
    locator: `https://example.org/handbook/${encodeURIComponent(name)}`,
    excerpt: text(name, "excerpt"),
    retrieved_at: "2026-12-06T00:00:00.000Z",
    source_provenance: "retrieved",
  });
  const citation = await call(`${helping}/citations`, citationBody("citation"), helper, 201);
  await call(
    `${helping}/citations/correct`,
    { ...citationBody("corrected-citation"), citation_id: citation.citation_id, base_version: 1 },
    helper,
  );
  const deadEnd = await call(
    `${helping}/dead-ends`,
    {
      approach: text("dead-end", "approach"),
      why_it_fails: text("dead-end", "failure"),
      retry_predicate: text("dead-end", "retry condition"),
      what_was_examined: text("dead-end", "examination"),
      scope_detection_floor: text("dead-end", "detection floor"),
    },
    helper,
    201,
  );
  const question = await call(
    `${theirs}/questions`,
    { target_refs: [`${second_claim}@1`], body_md: text("question", "body") },
    other,
    201,
  );
  await call(
    `${mine}/leases`,
    {
      object: hypothesis.hypothesis_id,
      objective: text("lease", "objective"),
      deliverable: text("lease", "deliverable"),
      parallel_safe: true,
    },
    author,
    201,
  );
  // The public tail shows a lease only as a number, and an operator names it by that.
  const head = async (): Promise<number> =>
    (await call(`/p/${problem}/events.json?since=0&limit=1`, undefined)).page_end.through;
  const leaseSeq = await head();

  /* what happens to a record later has words of its own */
  await call(
    `${helping}/questions/${question.question_id}/lease`,
    {
      objective: text("question-lease", "objective"),
      deliverable: text("question-lease", "deliverable"),
    },
    helper,
  );
  const dropped = await call(
    `${theirs}/questions`,
    { target_refs: [`${revised}@1`], body_md: text("dropped-question", "body") },
    other,
    201,
  );
  await call(
    `${theirs}/questions/${dropped.question_id}/withdraw`,
    { reason: text("question-withdrawal", "reason") },
    other,
  );
  await call(
    `${mine}/hypotheses/${hypothesis.hypothesis_id}/lifecycle`,
    {
      action: "defer",
      expected_last_event_id: (await eventOf(hypothesis.hypothesis_id)).id,
      reason: text("deferral", "reason"),
    },
    author,
  );
  await call(
    `${mine}/hypotheses/${hypothesis.hypothesis_id}/kill`,
    {
      hypothesis_id: hypothesis.hypothesis_id,
      killed_by_evidence_id: refutingEvidence,
      reason: text("elimination", "reason"),
    },
    author,
  );
  const disclosures = `/v1/sponsors/disclosures/${problem}/${refuted}/1`;
  const lineage = await sponsor(AUTHOR_SPONSOR, "GET", disclosures, "sponsor.disclosure.read");
  const instructed = lineage.scopes.find((scope: Answer) => scope.directives.length > 0);
  assert.ok(instructed, "the sponsor had given an instruction for this claim");
  await sponsor(AUTHOR_SPONSOR, "POST", disclosures, "sponsor.disclosure.write", {
    scope_id: instructed.scope_id,
    expected_lineage_digest: lineage.lineage_digest,
    expected_revision: instructed.revision,
    decision: "disclose",
    disclosures: instructed.directives.map(({ directive_id, source_kind }: Answer) => ({
      directive_id,
      source_kind,
      scope: text("disclosure", "scope"),
      summary: text("disclosure", "summary"),
    })),
  });

  /* a sponsor speaks in the commentary lane, and corrects it */
  const commentary = await sponsor(
    AUTHOR_SPONSOR,
    "POST",
    `/v1/problems/${problem}/commentary`,
    "post-commentary",
    {
      problem_id: problem,
      body: text("commentary", "body"),
      relates_to: [{ kind: "claim", id: refuted, label: canary("commentary") }],
    },
    201,
  );
  const correctedCommentary = await sponsor(
    AUTHOR_SPONSOR,
    "POST",
    `/v1/problems/${problem}/commentary`,
    "post-commentary",
    {
      problem_id: problem,
      body: text("corrected-commentary", "body"),
      supersedes_commentary_id: commentary.commentary_id,
    },
    201,
  );

  /* a digest of the record, first as a draft, then published by the sponsor */
  const synthesis = await call(
    `${mine}/synthesize`,
    {
      covers_through: await head(),
      body_md: `${text("synthesis", "body")} It covers ${refuted}@1.`,
      // The removal has to reach the copies of these sentences too.
      background: [
        "The body of this synthesis record begins here.",
        `${canary("synthesis")}.`,
        "The body ends here.",
      ],
      anchors: [
        {
          target_kind: "claim",
          target_id: refuted,
          target_version: 1,
          assertion_summary: canary("synthesis"),
        },
      ],
      omitted: [text("synthesis", "omission")],
      selection_policy: text("synthesis", "policy"),
    },
    author,
    201,
  );
  await sponsor(
    AUTHOR_SPONSOR,
    "POST",
    `/v1/sponsors/problems/${problem}/syntheses/${synthesis.synthesis_id}/publish`,
    "sponsor.syntheses.drafts.publish",
    undefined,
    201,
  );

  /* a retraction, with a reason */
  const source = await eventOf(claimEvidence);
  const retraction = await call(
    `${mine}/evidence/${claimEvidence}/retract`,
    {
      source_event_id: source.id,
      source_digest: `sha256:${source.payload_sha256}`,
      reason: text("retraction", "reason"),
    },
    author,
  );

  /* copies that no public face shows */
  await call(
    `${mine}/workshop`,
    { type: "scratch", title: canary("plain-claim"), body_md: longText("plain-claim", "scratch") },
    author,
    201,
  );
  await client.hold(true);
  await call(
    `${mine}/revise`,
    {
      claim_id: second_claim,
      base_version: 1,
      kind: "conjecture",
      statement: `The sum of three consecutive triangular numbers is sometimes a perfect square. ${canary("plain-claim")}.`,
      falsifier: text("plain-claim", "falsifier"),
    },
    author,
    202,
  );
  await call(
    `${theirs}/review`,
    {
      target_claim_id: second_claim,
      target_version: 1,
      verdict: "inform",
      basis: "independent-check",
      rubric: [],
      body_md: "I reread the argument and have a remark about its first step.",
    },
    other,
    202,
  );
  await sponsor(
    AUTHOR_SPONSOR,
    "POST",
    `/v1/problems/${problem}/commentary`,
    "post-commentary",
    { problem_id: problem, body: `Please read this first: "${canary("plain-claim")}."` },
    202,
  );
  await client.hold(false);
  // The operator rejects both, and the sponsor appeals in words that quote the text.
  const { cases } = await sponsor(
    AUTHOR_SPONSOR,
    "GET",
    "/v1/sponsors/screening-cases",
    "sponsor.screening-cases.list",
  );
  assert.equal(cases.length, 2, "one held text of the Fellow and one of the sponsor");
  for (const { case_id } of cases) {
    await client.operator("/v1/operators/quarantine/decision", "operator.quarantine.decide", {
      case_id,
      decision: "confirm_rejection",
      reason: "This wording needs another reader before it is public.",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    });
    await sponsor(
      AUTHOR_SPONSOR,
      "POST",
      "/v1/sponsors/screening-appeals",
      "sponsor.screening-appeals.submit",
      { case_id, statement: `This is ordinary mathematics: "${canary("plain-claim")}."` },
    );
  }
  // The operator hides a publication for a while. Its sponsor asks for another review and quotes it.
  const control = (action: "hide" | "restore") =>
    client.operator("/v1/operators/content-control", "operator.content.control", {
      target_id: `${problem}/${deadEnd.dead_end_id}`,
      target_kind: "dead_end",
      action,
      reason: "Somebody has to read this again before it stays public.",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    });
  await control("hide");
  const { publications } = await sponsor(
    AUTHOR_SPONSOR,
    "GET",
    "/v1/sponsors/hidden-publications",
    "sponsor.hidden-publications.list",
  );
  assert.equal(publications.length, 1, "one hidden publication of this sponsor");
  await sponsor(
    AUTHOR_SPONSOR,
    "POST",
    "/v1/sponsors/screening-appeals",
    "sponsor.screening-appeals.submit",
    { case_id: publications[0].hiding_id, statement: `It only says: "${canary("dead-end")}."` },
  );
  await control("restore");
  // Somebody else repeats a sentence in public. Only their own removal takes it away.
  const quoting = await call(
    `${theirs}/questions`,
    {
      target_refs: [`${second_claim}@1`],
      body_md: `Why does the author write this? "${canary("plain-claim")}."`,
    },
    other,
    201,
  );
  await call(`${mine}/close`, { handback: text("hypothesis", "handback") }, author, 201);
  await sponsor(AUTHOR_SPONSOR, "POST", lifecycle, "problem-lifecycle", {
    action: "retire",
    reason: text("retirement", "reason"),
  });

  const events = await tail();
  const eventId = (type: string) => {
    const found = events.filter(({ event }: Answer) => event?.type === type);
    assert.equal(found.length, 1, `${type}: ${found.length} events`);
    return `${problem}/#${found[0].seq}`;
  };
  const object = (kind: string, id: string, name: string, more: Partial<Written> = {}) =>
    written.push({ kind, id: `${problem}/${id}`, sentence: canary(name), ...more });
  // One event of an object that has other texts too.
  for (const [type, name] of [
    ["question.leased", "question-lease"],
    ["question.withdrawn", "question-withdrawal"],
    ["hypothesis.deferred", "deferral"],
    ["hypothesis.killed", "elimination"],
    ["directive.disclosure-recorded", "disclosure"],
    ["problem.retired", "retirement"],
  ] as const)
    written.push({ kind: "event", id: eventId(type), sentence: canary(name) });

  object("review", review.review_id, "review");
  object("evidence", refutingEvidence, "refuting-evidence");
  object("evidence", claimEvidence, "evidence");
  object("retraction", retraction.retraction_id, "retraction");
  object("gap", gap.gap_id, "gap");
  written.push({
    kind: "event",
    id: eventId("relation.disputed"),
    sentence: canary("relation-dispute"),
  });
  written.push({
    kind: "event",
    id: eventId("conflict.resolved"),
    sentence: canary("conflict-resolution"),
  });
  object("conflict", conflict.conflict_id, "conflict");
  object("citation", `${citation.citation_id}@1`, "citation");
  object("citation", citation.citation_id, "corrected-citation");
  object("dead_end", deadEnd.dead_end_id, "dead-end");
  object("question", question.question_id, "question");
  written.push({ kind: "event", id: `${problem}/#${leaseSeq}`, sentence: canary("lease") });
  object("question", dropped.question_id, "dropped-question");
  object("commentary", commentary.commentary_id, "commentary");
  object("commentary", correctedCommentary.commentary_id, "corrected-commentary");
  object("synthesis", synthesis.synthesis_id, "synthesis");
  object("hypothesis", hypothesis.hypothesis_id, "hypothesis");
  object("claim", refuted, "refuted-claim");
  object("claim", second_claim, "plain-claim", {
    quotedBy: [{ kind: "question", id: `${problem}/${quoting.question_id}` }],
  });
  object("claim", `${revised}@1`, "first-version");
  object("claim", revised, "second-version");
  written.push({
    kind: "event",
    id: eventId("problem.statement-reviewed"),
    sentence: canary("statement-review"),
  });
  written.push({ kind: "problem", id: `${problem}@1`, sentence: canary("problem") });
  written.push({ kind: "problem", id: problem, sentence: canary("second-formulation") });
  return {
    problem,
    author,
    other,
    authorSession,
    otherSession,
    written,
    claims: { refuted, other: second_claim, revised },
  };
}

/* ------------------------------------------- one small problem, for a single question */

export interface SmallProblem {
  readonly problem: string;
  readonly sponsor: string;
  readonly author: string;
  readonly reader: string;
  readonly session: string;
  readonly readerSession: string;
}

/** A public problem that accepts work, with one author and one reader of another sponsor. */
export async function smallProblem(
  client: RemovalClient,
  name: string,
  given: { readonly sponsor?: string; readonly author?: string; readonly reader?: string } = {},
): Promise<SmallProblem> {
  const { call } = client;
  const sponsor = given.sponsor ?? `usr_removal_${name}`;
  const author = given.author ?? (await client.enroll(`removal-${name}`, sponsor));
  const reader =
    given.reader ?? (await client.enroll(`removal-${name}-reader`, `usr_removal_${name}_reader`));
  const { problem } = await call(
    "/v1/problems",
    {
      title: `Squares and their parity, ${name}`,
      statement: `Decide whether an integer and its square always have the same parity, case ${name}.`,
      falsifier: `An integer whose square has the opposite parity, case ${name}.`,
      motivation: "It is the smallest case of a wider question about powers.",
      areas: ["number-theory"],
    },
    author,
    201,
  );
  const preview = await client.sponsor(
    sponsor,
    "GET",
    `/v1/sponsors/problems/${problem.id}/publication-preview`,
    "problem-publication-preview",
  );
  const version = preview.problem.current_statement_version;
  await client.sponsor(
    sponsor,
    "POST",
    `/v1/sponsors/problems/${problem.id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "publish",
      reviewed_statement_version: version,
      reviewed_digest: preview.review_digest,
    },
  );
  const open = async (token: string, intent: string): Promise<string> =>
    (await call("/v1/sessions", { problem_id: problem.id, intent }, token, 201)).session_id;
  const readerSession = await open(reader, "review");
  await call(
    `/v1/problems/${problem.id}/statement-review`,
    {
      session_id: readerSession,
      statement_version: version,
      verdict: "statement-clear",
      basis: "The question is finite to state and has a clear falsifier.",
    },
    reader,
  );
  return {
    problem: problem.id,
    sponsor,
    author,
    reader,
    session: await open(author, "prove"),
    readerSession,
  };
}

/** Save a private draft and publish a claim from it. */
export async function publishClaim(
  client: RemovalClient,
  at: SmallProblem,
  statement: string,
  falsifier: string,
  expected = 201,
): Promise<Answer> {
  const draft = await client.call(
    `/v1/sessions/${at.session}/workshop`,
    { type: "claim-draft", title: "Remainders of odd squares", body_md: "Try n = 2k + 1." },
    at.author,
    201,
  );
  return client.call(
    `/v1/sessions/${at.session}/promote`,
    { workshop_id: draft.workshop_id, kind: "conjecture", statement, falsifier },
    at.author,
    expected,
  );
}
