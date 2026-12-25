import { expect, test } from "bun:test";
import {
  type ClaimDependencyPin,
  type ProblemAdmissionMode,
  ProblemGovernanceEventSchema,
  type ProblemLifecycleActionRequest,
  ProblemListingResponseSchema,
  ProblemReviewFailureResponseSchema,
} from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import {
  canonicalJson,
  type KraterLedgerProjectionPlan,
  sha256Hex,
  writeLedgerEvent,
} from "../../src/krater/krater.ts";
import { readPublishedProblemResolution } from "../../src/ledger/problem-resolution-read.ts";
import { SCIENTIFIC_INDEPENDENCE_POLICY } from "../../src/ledger/scientific-checks.ts";
import { applyPublicProblemGovernance } from "../../src/problems/lifecycle-ledger.ts";
import { prepareProblemResolution } from "../../src/problems/resolution-admission.ts";
import { readFullPack } from "../../src/sessions/full-pack.ts";
import {
  FELLOW,
  NOW,
  PROBLEM,
  publicationContextFixture,
  SPONSOR,
} from "../support/publication-context.ts";

type Fixture = Awaited<ReturnType<typeof publicationContextFixture>>;
type Problem = Parameters<typeof applyPublicProblemGovernance>[1];
type Source = { eventId: string; seq: number; hash: string; body: string };
const CLAIM = "C-1";
const SUMMARY = "Two equals two within the exact declared finite scope.";
const BOUNDARY = {
  verified: ["The exact equality two equals two."],
  mechanisms: ["An attempted falsifier and two independent full write-up verifications."],
  independence_tiers: ["T2"],
  remaining_external_validation: ["No claim beyond the finite proposition was checked."],
};
const TITLE = "A finite equality question";
const snapshot = (f: Fixture) =>
  f.sql.query("SELECT * FROM problems WHERE id = ?").get(PROBLEM) as Problem;
const request = (key: string) =>
  new Request(`https://a.asimposium.org/v1/sponsors/problems/${PROBLEM}/lifecycle`, {
    method: "POST",
    headers: { "idempotency-key": key },
  });

/** The complete production migrations and actual Krater/lifecycle writer run
 * in native SQLite. This does not claim Workerd, HTTP authentication, or real
 * external binding coverage. Scientific fixture publications are deliberately
 * seeded below the route layer, with real retained bytes and chain digests. */
async function fixture() {
  const f = await publicationContextFixture();
  let serial = 0;
  const source = async (
    type: string,
    kind: string,
    objectId: string | null,
    payload: Record<string, unknown>,
    projection?: KraterLedgerProjectionPlan["statementsAfterEvent"],
    fellow: string | null = FELLOW,
    sponsor = SPONSOR,
    version = 1,
  ): Promise<Source> => {
    const eventId = `EV-RESOLUTION-${++serial}`;
    const body = canonicalJson(payload);
    const result = await writeLedgerEvent(
      f.db,
      {
        problemId: PROBLEM,
        eventId,
        idempotencyKey: `seed-${eventId}`,
        requestDigest: await sha256Hex(body),
        eventType: type,
        objectKind: kind,
        objectId: objectId ?? eventId,
        objectVersion: version,
        payloadJson: body,
        createdAt: NOW(),
        attribution:
          fellow === null
            ? {
                principalType: "sponsor",
                sponsorId: sponsor,
                fellowId: null,
                sessionId: null,
                modelSelfDeclared: null,
                harness: null,
              }
            : {
                sponsorId: sponsor,
                fellowId: fellow,
                sessionId: "S-CONTEXT",
                modelSelfDeclared: `model-${fellow}`,
                harness: "native-fixture",
              },
      },
      { statementsAfterEvent: projection ?? (() => []) },
    );
    return { eventId, seq: result.seq, hash: result.payloadSha256, body };
  };
  f.sql
    .query("UPDATE problems SET title = ?, created_by_fellow_id = ? WHERE id = ?")
    .run(TITLE, FELLOW, PROBLEM);
  const formulation = {
    id: PROBLEM,
    title: TITLE,
    current_statement_version: 1,
    statement: "Exact public problem statement.",
    falsifier: "Exact public falsifier.",
    motivation: "Exact public motivation.",
    updated_at: NOW(),
  };
  const admitted = await source(
    "problem.admitted",
    "problem",
    PROBLEM,
    {
      action: "publish",
      acting_principal: { type: "sponsor", id: SPONSOR },
      source_fellow_id: FELLOW,
      previous_status: "private-draft",
      previous_statement_version: 1,
      problem: { ...formulation, status: "sharpening" },
    },
    undefined,
    null,
  );
  /** The first version of another problem, or the next one of this problem. */
  const publishFormulation = async (problemId: string, version = 1) => {
    const eventId = `EV-FORMULATION-${++serial}`;
    const { title, status } = f.sql
      .query("SELECT title, status FROM problems WHERE id = ?")
      .get(problemId) as { title: string; status: string };
    const statement =
      version === 1 ? formulation.statement : `Exact public problem statement, version ${version}.`;
    const body = canonicalJson({
      action: version === 1 ? "publish" : "revise-statement",
      acting_principal: { type: "sponsor", id: SPONSOR },
      source_fellow_id: FELLOW,
      previous_status: version === 1 ? "private-draft" : status,
      previous_statement_version: version === 1 ? 1 : version - 1,
      problem: {
        ...formulation,
        id: problemId,
        title,
        statement,
        current_statement_version: version,
        status: version === 1 ? "sharpening" : status,
      },
    });
    await writeLedgerEvent(
      f.db,
      {
        problemId,
        eventId,
        idempotencyKey: `seed-${eventId}`,
        requestDigest: await sha256Hex(body),
        eventType: version === 1 ? "problem.admitted" : "problem.statement-revised",
        objectKind: "problem",
        objectId: problemId,
        objectVersion: version,
        payloadJson: body,
        createdAt: NOW(),
        attribution: {
          principalType: "sponsor",
          sponsorId: SPONSOR,
          fellowId: null,
          sessionId: null,
          modelSelfDeclared: null,
          harness: null,
        },
      },
      {
        statementsAfterEvent: () =>
          version === 1
            ? []
            : [
                f.db
                  .prepare(`INSERT INTO problem_statement_versions
                    (problem_id,version,statement,norm_hash,falsifier,motivation,created_at)
                    VALUES(?,?,?,?,?,?,?)`)
                  .bind(
                    problemId,
                    version,
                    statement,
                    `sha256:statement-${version}`,
                    formulation.falsifier,
                    formulation.motivation,
                    NOW(),
                  ),
                f.db
                  .prepare("UPDATE problems SET current_statement_version = ? WHERE id = ?")
                  .bind(version, problemId),
                f.db
                  .prepare("UPDATE claims SET statement_drift = 1 WHERE problem_id = ?")
                  .bind(problemId),
              ],
      },
    );
  };
  const publishResult = async (
    claimId = CLAIM,
    version = 1,
    dependencies: ClaimDependencyPin[] = [],
  ) => {
    const suffix = claimId === CLAIM && version === 1 ? "" : `C${claimId.slice(2)}V${version}`;
    const proofId = `E-PROOF${suffix}`;
    const claimBody = {
      falsifier: "An unequal result.",
      kind: "lemma",
      statement:
        version === 1
          ? "Two equals two."
          : `Two equals two within the finite scope, revision ${version}.`,
    };
    const contentDigest = `sha256:${await sha256Hex(canonicalJson(claimBody))}`;
    const claim = await source(
      version === 1 ? "claim.created" : "claim.revised",
      "claim",
      claimId,
      {
        claim_id: claimId,
        ...(version > 1 ? { base_version: version - 1 } : {}),
        ...claimBody,
        dependency_pins: dependencies,
        scientific_provenance: { model_family_self_declared: "gpt" },
      },
      ({ sequence, payloadSha256, createdAt }) => [
        version === 1
          ? f.db
              .prepare(`INSERT INTO claims
      (id,problem_id,statement,payload_sha256,source_seq,created_at) VALUES(?,?,?,?,?,?)`)
              .bind(claimId, PROBLEM, claimBody.statement, payloadSha256, sequence, createdAt)
          : f.db
              .prepare(`UPDATE claims SET statement = ?, payload_sha256 = ?, source_seq = ?
          WHERE problem_id = ? AND id = ?`)
              .bind(claimBody.statement, payloadSha256, sequence, PROBLEM, claimId),
        f.db
          .prepare(`INSERT INTO claim_versions
      (claim_id,problem_id,version,kind,statement,falsifier,content_digest,editor_fellow_id,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`)
          .bind(
            claimId,
            PROBLEM,
            version,
            claimBody.kind,
            claimBody.statement,
            claimBody.falsifier,
            contentDigest,
            FELLOW,
            createdAt,
          ),
      ],
      FELLOW,
      SPONSOR,
      version,
    );
    const resultClaim: ClaimDependencyPin = {
      claim_id: claimId,
      version,
      content_digest: contentDigest,
      event_id: claim.eventId,
      payload_digest: claim.hash,
    };
    const evidence = async (
      id: string,
      direction: "supports" | "informs",
      fields: Record<string, unknown>,
    ) =>
      source(
        "evidence.created",
        "evidence",
        id,
        {
          bears_on_kind: "claim",
          bears_on_id: claimId,
          bears_on_version: version,
          kind: "argument",
          source_kind: "locator",
          mode: "confirmatory",
          computed_class: "citation",
          direction,
          body_md: "The complete finite argument.",
          ...fields,
        },
        ({ eventId, sequence, createdAt }) => [
          f.db
            .prepare(`INSERT INTO evidence
        (evidence_id,problem_id,bears_on_kind,bears_on_id,bears_on_version,direction,kind,source_kind,
         mode,computed_class,author_fellow_id,body_md,created_at,source_event_id,source_seq)
        VALUES(?,?,'claim',?,?,?,'argument','locator','confirmatory','citation',?,?,?,?,?)`)
            .bind(
              id,
              PROBLEM,
              claimId,
              version,
              direction,
              FELLOW,
              "The complete finite argument.",
              createdAt,
              eventId,
              sequence,
            ),
        ],
      );
    const proof = await evidence(proofId, "supports", {});
    const reference = { evidence_id: proofId, digest: `sha256:${proof.hash}` };
    await evidence(`E-CHECK${suffix}`, "informs", {
      falsification_check: {
        target_digest: contentDigest,
        attempted_falsifier: "Compare the two values.",
        capable_of_failure: "The values could differ.",
        result: "survived",
        evidence: [reference],
      },
    });
    for (const [id, family] of [
      ["ONE", "claude"],
      ["TWO", "gemini"],
    ]) {
      const reviewer = `F-${id}`;
      await source(
        "review.created",
        "review",
        `R-${id}${suffix}`,
        {
          target_claim_id: claimId,
          target_version: version,
          verdict: "confirm",
          basis: "full-write-up",
          capable_of_failure: "The equality could fail.",
          body_md: "Independently verified the complete argument.",
          tier: "T2",
          independence_policy: SCIENTIFIC_INDEPENDENCE_POLICY,
          scientific_provenance: { model_family_self_declared: family },
          verification: {
            kind: "full-write-up",
            target_digest: contentDigest,
            evidence: reference,
            coverage: ["The complete equality argument."],
            result: "verified",
          },
        },
        ({ eventId, sequence, createdAt }) => [
          f.db
            .prepare(`INSERT INTO reviews
        (review_id,problem_id,target_claim_id,target_version,reviewer_fellow_id,tier,verdict,basis,
         capable_of_failure,body_md,created_at,source_event_id,source_seq)
        VALUES(?,?,?,?,?,'T2','confirm','full-write-up',?,?,?,?,?)`)
            .bind(
              `R-${id}${suffix}`,
              PROBLEM,
              claimId,
              version,
              reviewer,
              "The equality could fail.",
              "Independently verified the complete argument.",
              createdAt,
              eventId,
              sequence,
            ),
        ],
        reviewer,
        `usr_${id}`,
      );
    }
    const lineage = await sha256Hex(`resolution-lineage${suffix}`);
    const scope = await sha256Hex(`resolution-scope${suffix}`);
    const coverage = await sha256Hex(`resolution-coverage${suffix}`);
    const disclosureBody = {
      kind: "directive-disclosure",
      target: {
        problem_id: PROBLEM,
        claim_id: claimId,
        version,
        content_digest: contentDigest,
        publication_event_id: claim.eventId,
      },
      sponsor_id: SPONSOR,
      fellow_id: FELLOW,
      scope_id: scope,
      coverage_digest: coverage,
      revision: 1,
      decision: "no-undisclosed",
    };
    await source(
      "directive.disclosure-recorded",
      "directive-disclosure",
      null,
      disclosureBody,
      ({ eventId, sequence, payloadSha256, createdAt }) => [
        f.db
          .prepare(`INSERT INTO directive_disclosure_records
        (event_id,problem_id,claim_id,claim_version,content_digest,source_event_id,sponsor_id,fellow_id,
         scope_id,coverage_digest,lineage_digest,revision,decision,seq,idempotency_key_digest,request_digest,
         public_payload_sha256,public_payload_json,recorded_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,1,'no-undisclosed',?,?,?,?,?,?)`)
          .bind(
            eventId,
            PROBLEM,
            claimId,
            version,
            contentDigest,
            claim.eventId,
            SPONSOR,
            FELLOW,
            scope,
            coverage,
            lineage,
            sequence,
            scope,
            coverage,
            payloadSha256,
            canonicalJson(disclosureBody),
            createdAt,
          ),
        f.db
          .prepare(`INSERT INTO directive_disclosure_targets
        (problem_id,claim_id,claim_version,content_digest,source_event_id,lineage_digest,lineage_json,
         scope_requirements_json,invalidated,last_event_id,last_event_seq)
        VALUES(?,?,?,?,?,?,?,?,0,?,?)`)
          .bind(
            PROBLEM,
            claimId,
            version,
            contentDigest,
            claim.eventId,
            lineage,
            JSON.stringify({
              pins: [{ ...resultClaim, payload_json: claim.body }],
              fellows: [{ fellow_id: FELLOW, sponsor_id: SPONSOR }],
            }),
            JSON.stringify([{ scope_id: scope, coverage_digest: coverage }]),
            eventId,
            sequence,
          ),
      ],
      null,
    );
    return { claim, resultClaim, proof };
  };
  const { claim, resultClaim, proof } = await publishResult();
  const enter: Extract<ProblemLifecycleActionRequest, { action: "enter-result-review" }> = {
    action: "enter-result-review",
    result_claim: { claim_id: CLAIM, version: 1 },
  };
  const apply = (
    action: Parameters<typeof applyPublicProblemGovernance>[3],
    key: string,
    db = f.db,
  ) => applyPublicProblemGovernance(db, snapshot(f), SPONSOR, action, request(key));
  const publishClosing = async (
    selected = { claim, resultClaim },
    synthesisId = "SYNTH-CLOSING",
  ) => {
    const through = (
      f.sql.query("SELECT public_seq FROM problems WHERE id = ?").get(PROBLEM) as {
        public_seq: number;
      }
    ).public_seq;
    const closing = await source("synthesis.created", "synthesis", synthesisId, {
      published_by_principal_id: SPONSOR,
      covers_through: through,
      body_md: SUMMARY,
      anchors: [
        {
          target_kind: "claim",
          target_id: selected.resultClaim.claim_id,
          target_version: selected.resultClaim.version,
          target_seq: selected.claim.seq,
        },
      ],
      omitted: [],
      selection_policy: "Include the complete earned result basis.",
      dropped_single_author_count: 0,
      closing_resolution: {
        result_claim: {
          claim_id: selected.resultClaim.claim_id,
          version: selected.resultClaim.version,
        },
        direction: "affirmed",
        no_claim_boundary: BOUNDARY,
      },
    });
    return closing;
  };
  const resolve: Extract<ProblemLifecycleActionRequest, { action: "resolve" }> = {
    action: "resolve",
    direction: "affirmed",
    closing_synthesis: {
      synthesis_id: "SYNTH-CLOSING",
      summary: SUMMARY,
      no_claim_boundary: BOUNDARY,
    },
  };
  const control = (target: string, visibility: "hidden" | "visible") =>
    f.sql
      .query(`INSERT INTO content_controls
    (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
    SELECT ?,?,'ledger',?,?,'operator','privacy','operator-fixture','Current exact visibility control.',
      COALESCE(MAX(version),0)+1,? FROM content_controls WHERE problem_id=? AND target_ref=?`)
      .run(`CC-${++serial}`, PROBLEM, target, visibility, NOW(), PROBLEM, target);
  const hide = (target: string) => control(target, "hidden");
  return {
    ...f,
    source,
    apply,
    enter,
    resolve,
    publishClosing,
    publishFormulation,
    publishResult,
    control,
    hide,
    proof,
    claim,
    admitted,
    resultClaim,
  };
}
type ResolutionFixture = Awaited<ReturnType<typeof fixture>>;
async function using(run: (f: ResolutionFixture) => Promise<void>) {
  const f = await fixture();
  try {
    await run(f);
  } finally {
    f.sql.close();
  }
}
async function ready(f: ResolutionFixture) {
  const response = await f.apply(f.enter, "enter-review");
  expect(response.status, await response.clone().text()).toBe(200);
  return f.publishClosing();
}
function ledgerState(f: Fixture) {
  return {
    problem: f.sql
      .query(`SELECT public_seq,chain_digest,status,current_statement_version,
      resolution_summary,resolution_direction,resolution_no_claim_boundary,updated_at
      FROM problems WHERE id = ?`)
      .get(PROBLEM),
    global: f.sql.query("SELECT cursor FROM public_cursor WHERE singleton = 1").get() as {
      cursor: number;
    },
    events: f.sql.query("SELECT id,seq,payload_sha256 FROM events ORDER BY seq").all(),
    content: f.sql
      .query("SELECT event_id,payload_sha256 FROM event_content ORDER BY event_id")
      .all(),
    checkpoints: f.sql
      .query(
        "SELECT checkpoint_seq,checkpoint_digest FROM integrity_checkpoints ORDER BY checkpoint_seq",
      )
      .all(),
    idempotency: f.sql.query("SELECT * FROM idempotency ORDER BY idempotency_key").all(),
    outbox: f.sql.query("SELECT * FROM outbox ORDER BY id").all(),
  };
}
function beforeLedgerBatch(f: Fixture, mutate: () => void | Promise<void>) {
  let happened = false;
  const db = {
    prepare: f.db.prepare.bind(f.db),
    async batch(statements: readonly D1PreparedStatement[]) {
      if (
        !happened &&
        statements.some((s) =>
          /INSERT INTO idempotency/.test((s as unknown as { text: string }).text),
        )
      ) {
        happened = true;
        await mutate();
      }
      return f.db.batch([...statements]);
    },
  } as unknown as D1Database;
  return { db, happened: () => happened };
}

test("ordinary result resolution commits through the actual lifecycle transaction and replays exactly", () =>
  using(async (f) => {
    const closing = await ready(f);
    f.sql.query("UPDATE problems SET title = 'Forged mutable title' WHERE id = ?").run(PROBLEM);
    const before = ledgerState(f);
    const response = await f.apply(f.resolve, "resolve-result");
    expect(response.status, await response.clone().text()).toBe(200);
    const receipt = await response.json();
    const after = ledgerState(f);
    expect(after.events.length).toBe(before.events.length + 1);
    expect(after.checkpoints.length).toBe(before.checkpoints.length + 1);
    expect(after.problem).toMatchObject({
      status: "resolved",
      resolution_summary: SUMMARY,
      resolution_direction: "affirmed",
      resolution_no_claim_boundary: JSON.stringify(BOUNDARY),
    });
    const row = f.sql
      .query(`SELECT e.actor_fellow_id,e.actor_sponsor_id,e.actor_session_id,c.payload_json
    FROM events e JOIN event_content c ON c.event_id=e.id WHERE e.type='problem.resolved'`)
      .get() as {
      actor_fellow_id: string | null;
      actor_sponsor_id: string;
      actor_session_id: string | null;
      payload_json: string;
    };
    expect(row).toMatchObject({
      actor_fellow_id: null,
      actor_sponsor_id: SPONSOR,
      actor_session_id: null,
    });
    const event = ProblemGovernanceEventSchema.parse(JSON.parse(row.payload_json));
    expect(event.action).toBe("resolve");
    expect(event.problem).toMatchObject({
      title: TITLE,
      result_claim: f.resultClaim,
      closing_synthesis: {
        synthesis_id: "SYNTH-CLOSING",
        event_id: closing.eventId,
        seq: closing.seq,
        payload_digest: closing.hash,
        covers_through: closing.seq - 1,
      },
    });
    expect(event.source_fellow_id).toBe(FELLOW);
    expect(row.payload_json).not.toContain("Forged mutable title");
    expect(row.payload_json).not.toContain("resolution-lineage");
    expect(row.payload_json).not.toContain("The complete finite argument.");
    expect(await readPublishedProblemResolution(f.db, PROBLEM, closing.seq + 1)).toMatchObject({
      direction: "affirmed",
      summary: SUMMARY,
      no_claim_boundary: BOUNDARY,
      result_claim: f.resultClaim,
    });
    f.hide("E-PROOF@1");
    const afterHide = ledgerState(f);
    // A new append-only content control invalidates public reads, while the
    // scientific ledger and the already committed resolution stay unchanged.
    expect(afterHide).toEqual({ ...after, global: { cursor: after.global.cursor + 1 } });
    const replay = await f.apply(f.resolve, "resolve-result");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(receipt);
    expect(ledgerState(f)).toEqual(afterHide);
    const different = await f.apply(
      { ...f.resolve, direction: "refuted-as-stated" },
      "resolve-result",
    );
    expect(different.status).toBe(409);
    expect(ledgerState(f)).toEqual(afterHide);
  }));

test("a recorded resolution retains its historical scope while current hidden result evidence is qualified", () =>
  using(async (f) => {
    const closing = await ready(f);
    const response = await f.apply(f.resolve, "resolve-current-evidence");
    expect(response.status, await response.clone().text()).toBe(200);
    const through = closing.seq + 1;
    const before = await readPublishedProblemResolution(f.db, PROBLEM, through);
    expect(before).toMatchObject({
      summary: SUMMARY,
      result_claim: f.resultClaim,
      current_result: { status: "supported", through },
    });
    f.hide("E-PROOF@1");
    expect(await readPublishedProblemResolution(f.db, PROBLEM, through)).toMatchObject({
      summary: SUMMARY,
      result_claim: f.resultClaim,
      current_result: { status: "unavailable", through },
    });
    expect(snapshot(f).status).toBe("resolved");
  }));

for (const target of ["C-1", "C-1@1", "publication"]) {
  test(`current ${target} controls qualify an admitted result and append-only restoration recovers support`, () =>
    using(async (f) => {
      const closing = await ready(f);
      expect((await f.apply(f.resolve, "resolve-current-control")).status).toBe(200);
      const through = closing.seq + 1;
      // Unlisted publications remain publicly readable; recognition's listed-
      // only policy must not be imported into this scientific qualification.
      f.sql.query("UPDATE problems SET unlisted=1 WHERE id=?").run(PROBLEM);
      const before = await readPublishedProblemResolution(f.db, PROBLEM, through);
      expect(before?.current_result).toEqual({ status: "supported", through });
      const reference = target === "publication" ? `#${f.claim.seq}` : target;
      f.hide(reference);
      const hidden = await readPublishedProblemResolution(f.db, PROBLEM, through);
      expect(hidden).toMatchObject({
        summary: SUMMARY,
        result_claim: f.resultClaim,
        current_result: { status: "unavailable", through },
      });
      f.control(reference, "visible");
      expect(await readPublishedProblemResolution(f.db, PROBLEM, through)).toEqual(before);
      expect(snapshot(f).status).toBe("resolved");
    }));
}

test("redacting the result source qualifies the retained resolution without copying unavailable claim bytes", () =>
  using(async (f) => {
    const closing = await ready(f);
    expect((await f.apply(f.resolve, "resolve-redacted-result")).status).toBe(200);
    const through = closing.seq + 1;
    f.sql
      .query(`UPDATE event_content SET payload_json='{}',redacted_at=?,
        redaction_reason='Current lawful redaction.' WHERE event_id=?`)
      .run(NOW(), f.claim.eventId);
    expect(await readPublishedProblemResolution(f.db, PROBLEM, through)).toMatchObject({
      summary: SUMMARY,
      result_claim: f.resultClaim,
      current_result: { status: "unavailable", through },
    });
  }));

test("a newer result version qualifies the recorded pin without rewriting its historical evidence cut", () =>
  using(async (f) => {
    const closing = await ready(f);
    expect((await f.apply(f.resolve, "resolve-before-revision")).status).toBe(200);
    const resolvedThrough = closing.seq + 1;
    // Only an older log can hold a revision after the end: the write itself refuses one now.
    // This is a regression test of the reader, so the seed puts the end aside for one event.
    const setStatus = f.sql.query("UPDATE problems SET status=? WHERE id=?");
    await expect(f.publishResult(CLAIM, 2)).rejects.toMatchObject({
      code: "KRATER_PROBLEM_CLOSED",
    });
    setStatus.run("active", PROBLEM);
    await f.publishResult(CLAIM, 2);
    setStatus.run("resolved", PROBLEM);
    const through = snapshot(f).public_seq;
    expect(await readPublishedProblemResolution(f.db, PROBLEM, through)).toMatchObject({
      result_claim: f.resultClaim,
      current_result: { status: "changed", through },
    });
    // A revision invalidates the old sponsor disclosure in the current
    // projection. Historical cuts retain that qualification too.
    expect(
      (await readPublishedProblemResolution(f.db, PROBLEM, resolvedThrough))?.current_result,
    ).toEqual({ status: "needs-review", through: resolvedThrough });
  }));

test("an authored retraction removes current support while preserving recorded resolution history", () =>
  using(async (f) => {
    const closing = await ready(f);
    expect((await f.apply(f.resolve, "resolve-before-retraction")).status).toBe(200);
    const resolvedThrough = closing.seq + 1;
    const reason = "Author correction: the original equality argument used an invalid boundary.";
    const retraction = await f.source(
      "object.retracted",
      "retraction",
      "RT-RESULT",
      { target_object: CLAIM, reason },
      ({ sequence, createdAt }) => [
        f.db
          .prepare(`INSERT INTO retractions
          (retraction_id,problem_id,target_object,reason,author_fellow_id,created_at,seq)
          VALUES('RT-RESULT',?,?,?,?,?,?)`)
          .bind(PROBLEM, CLAIM, reason, FELLOW, createdAt, sequence),
      ],
    );
    expect(await readPublishedProblemResolution(f.db, PROBLEM, retraction.seq)).toMatchObject({
      summary: SUMMARY,
      result_claim: f.resultClaim,
      current_result: { status: "needs-review", through: retraction.seq },
    });
    expect(
      (await readPublishedProblemResolution(f.db, PROBLEM, resolvedThrough))?.current_result,
    ).toEqual({ status: "supported", through: resolvedThrough });
  }));

test("a hidden pinned premise qualifies a separately supported result and restoration recovers the whole chain", () =>
  using(async (f) => {
    const dependent = await f.publishResult("C-2", 1, [f.resultClaim]);
    const entered = await f.apply(
      { ...f.enter, result_claim: { claim_id: "C-2", version: 1 } },
      "enter-dependent-result",
    );
    expect(entered.status, await entered.clone().text()).toBe(200);
    const closing = await f.publishClosing(dependent);
    const response = await f.apply(f.resolve, "resolve-dependent-result");
    expect(response.status, await response.clone().text()).toBe(200);
    const through = closing.seq + 1;
    const before = await readPublishedProblemResolution(f.db, PROBLEM, through);
    expect(before?.current_result).toEqual({ status: "supported", through });
    f.hide("C-1@1");
    expect(await readPublishedProblemResolution(f.db, PROBLEM, through)).toMatchObject({
      result_claim: dependent.resultClaim,
      current_result: { status: "unavailable", through },
    });
    f.control("C-1@1", "visible");
    expect(await readPublishedProblemResolution(f.db, PROBLEM, through)).toEqual(before);
  }));

test("a result hidden after scientific assessment cannot escape the final resolution source check", () =>
  using(async (f) => {
    const closing = await ready(f);
    expect((await f.apply(f.resolve, "resolve-before-read-race")).status).toBe(200);
    const through = closing.seq + 1;
    let raced = false;
    const db = {
      prepare: f.db.prepare.bind(f.db),
      async batch(statements: readonly D1PreparedStatement[]) {
        if (
          !raced &&
          statements.some((statement) =>
            (statement as unknown as { text: string }).text.includes("JOIN events resolution"),
          )
        ) {
          raced = true;
          f.hide("C-1@1");
        }
        return f.db.batch([...statements]);
      },
    } as unknown as D1Database;
    expect(await readPublishedProblemResolution(db, PROBLEM, through)).toBeUndefined();
    expect(raced).toBe(true);
    expect(await readPublishedProblemResolution(f.db, PROBLEM, through)).toMatchObject({
      summary: SUMMARY,
      current_result: { status: "unavailable", through },
    });
  }));

test("a full public page rechecks result science outside its event window before releasing qualified resolution", () =>
  using(async (f) => {
    const closing = await ready(f);
    expect((await f.apply(f.resolve, "resolve-full-page-evidence")).status).toBe(200);
    const through = closing.seq + 1;
    let release: (() => Promise<void>) | undefined;
    const input = {
      session: "PUBLIC-FACE",
      problem: PROBLEM,
      through,
      after: closing.seq,
      requestedMaxTokens: 8000,
      membership: "none" as const,
    };
    const page = await readFullPack(f.db, {
      ...input,
      captureRelease: (guard) => {
        release = guard;
      },
      publicFace: {
        preamble: "Historical publications with current source qualifications.",
        context: [],
        actions: [],
        omitted: [{ reason: "historical_publications" }],
        witnesses: [],
      },
    });
    const record = JSON.parse(
      page.items.find((item) => item.kind === "full-event")?.body ?? "null",
    );
    expect(record.content_omitted).toBeNull();
    expect(record.content.current_result).toEqual({ status: "supported", through });
    expect(release).toBeFunction();
    if (release === undefined)
      throw new Error("The public page did not capture its release guard.");
    f.hide("E-PROOF@1");
    await expect(release()).rejects.toThrow("FULL_PACK_SOURCE_CHANGED");
    const refreshed = await readFullPack(f.db, {
      ...input,
      publicFace: {
        preamble: "Historical publications with current source qualifications.",
        context: [],
        actions: [],
        omitted: [{ reason: "historical_publications" }],
        witnesses: [],
      },
    });
    const current = JSON.parse(
      refreshed.items.find((item) => item.kind === "full-event")?.body ?? "null",
    );
    expect(current.content).toMatchObject({
      summary: SUMMARY,
      current_result: { status: "unavailable", through },
    });
  }));

for (const [name, mutate] of [
  ["exact scientific hide", (f: ResolutionFixture) => f.hide("E-PROOF@1")],
  ["closing synthesis hide", (f: ResolutionFixture) => f.hide("SYNTH-CLOSING@1")],
  ["formulation sequence hide", (f: ResolutionFixture) => f.hide(`#${f.admitted.seq}`)],
  [
    "lawful scientific redaction",
    (f: ResolutionFixture) =>
      f.sql
        .query(`UPDATE event_content SET payload_json = '{}', redacted_at = ?,
          redaction_reason = 'Current lawful redaction.' WHERE event_id = ?`)
        .run(NOW(), f.proof.eventId),
  ],
  [
    "disclosure invalidation",
    (f: ResolutionFixture) => f.sql.exec("UPDATE directive_disclosure_targets SET invalidated = 1"),
  ],
  [
    "claim statement drift",
    (f: ResolutionFixture) => f.sql.exec("UPDATE claims SET statement_drift = 1"),
  ],
  [
    "sponsor tombstone",
    (f: ResolutionFixture) =>
      f.sql
        .query("UPDATE sponsors SET tombstoned_at = ? WHERE sponsor_id = ?")
        .run(Date.now(), SPONSOR),
  ],
  [
    "new ledger event",
    async (f: ResolutionFixture) => {
      await f.source("question.asked", "question", "Q-LATER", {
        body_md: "A concurrent question.",
      });
    },
  ],
] as const) {
  test(`resolution refuses ${name} immediately before commit without partial ledger effects`, () =>
    using(async (f) => {
      await ready(f);
      let expected: ReturnType<typeof ledgerState> | undefined;
      const race = beforeLedgerBatch(f, async () => {
        await mutate(f);
        expected = ledgerState(f);
      });
      const response = await f.apply(f.resolve, "racing-resolution", race.db);
      expect(race.happened()).toBe(true);
      expect(response.status, await response.clone().text()).toBe(409);
      if (expected === undefined) throw new Error("Resolution race did not capture its state");
      expect(ledgerState(f)).toEqual(expected);
      expect(snapshot(f).status).toBe("under-result-review");
    }));
}

test("a new proof gap requires a refreshed closing synthesis before terminal publication", () =>
  using(async (f) => {
    await ready(f);
    await f.source("gap.filed", "gap", "G-2", { description: "A separate open proof obligation." });
    const before = ledgerState(f);
    const refused = await f.apply(f.resolve, "resolve-old-cut");
    expect(refused.status, await refused.clone().text()).toBe(422);
    expect(ledgerState(f)).toEqual(before);
    const synthesisId = "SYNTH-AFTER-GAP";
    await f.publishClosing(undefined, synthesisId);
    const refreshed = await f.apply(
      {
        ...f.resolve,
        closing_synthesis: { ...f.resolve.closing_synthesis, synthesis_id: synthesisId },
      },
      "resolve-new-cut",
    );
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
  }));

test("a downstream projection failure rolls back the resolution envelope and all ledger settlement", () =>
  using(async (f) => {
    await ready(f);
    f.sql.exec(`CREATE TRIGGER planted_resolution_failure BEFORE UPDATE OF status ON problems
    WHEN NEW.status = 'resolved' BEGIN SELECT RAISE(ABORT, 'planted resolution projection failure'); END;`);
    const before = ledgerState(f);
    await expect(f.apply(f.resolve, "rollback-resolution")).rejects.toThrow(
      "planted resolution projection failure",
    );
    expect(ledgerState(f)).toEqual(before);
  }));

test("entering result review rechecks sponsor authority in the ledger transaction", () =>
  using(async (f) => {
    const before = ledgerState(f);
    const race = beforeLedgerBatch(f, () => {
      f.sql
        .query("UPDATE sponsors SET tombstoned_at = ? WHERE sponsor_id = ?")
        .run(Date.now(), SPONSOR);
    });
    const response = await f.apply(f.enter, "racing-review", race.db);
    expect(race.happened()).toBe(true);
    expect(response.status, await response.clone().text()).toBe(409);
    expect(ledgerState(f)).toEqual(before);
    expect(snapshot(f).status).toBe("active");
  }));

test("a revised result can replace its stale review pin and earn resolution without losing prior receipts", () =>
  using(async (f) => {
    const first = await f.apply(f.enter, "original-review");
    expect(first.status, await first.clone().text()).toBe(200);
    const firstReceipt = await first.json();
    const originalSelection = f.sql
      .query<
        { id: string; payload_json: string },
        []
      >(`SELECT e.id,c.payload_json FROM events e JOIN event_content c ON c.event_id=e.id
        WHERE e.type='problem.result-review-started'`)
      .get();
    if (originalSelection === null) throw new Error("Original result selection was not recorded");
    await f.publishClosing();
    const revised = await f.publishResult(CLAIM, 2);
    const beforeStaleResolution = ledgerState(f);
    expect((await f.apply(f.resolve, "stale-result-resolution")).status).toBe(422);
    expect(ledgerState(f)).toEqual(beforeStaleResolution);

    const select = { ...f.enter, result_claim: { claim_id: CLAIM, version: 2 } };
    const replacement = await f.apply(select, "revised-review");
    expect(replacement.status, await replacement.clone().text()).toBe(200);
    const replacementReceipt = await replacement.json();
    expect(replacementReceipt).toMatchObject({
      problem: { status: "under-result-review", result_claim: revised.resultClaim },
    });
    const selections = f.sql
      .query(`SELECT e.id,c.payload_json FROM events e JOIN event_content c ON c.event_id=e.id
        WHERE e.type='problem.result-review-started' ORDER BY e.seq`)
      .all() as { id: string; payload_json: string }[];
    expect(selections).toHaveLength(2);
    expect(selections[0]).toEqual(originalSelection);
    const selected = selections[1];
    if (selected === undefined) throw new Error("Replacement selection was not recorded");
    expect(ProblemGovernanceEventSchema.parse(JSON.parse(selected.payload_json))).toMatchObject({
      previous_status: "under-result-review",
      problem: { result_claim: revised.resultClaim },
    });
    const afterSelection = ledgerState(f);
    expect((await f.apply(f.resolve, "old-closing-after-revision")).status).toBe(422);
    expect(ledgerState(f)).toEqual(afterSelection);

    const closing = await f.publishClosing(revised, "SYNTH-UPDATED");
    const closingAction = {
      ...f.resolve,
      closing_synthesis: { ...f.resolve.closing_synthesis, synthesis_id: "SYNTH-UPDATED" },
    };
    const admission = await prepareProblemResolution(f.db, snapshot(f), closingAction);
    expect(admission.ok, admission.ok ? "" : admission.reason).toBe(true);
    const response = await f.apply(closingAction, "resolve-revised-result");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await readPublishedProblemResolution(f.db, PROBLEM, closing.seq + 1)).toMatchObject({
      result_claim: revised.resultClaim,
      closing_synthesis: { synthesis_id: "SYNTH-UPDATED" },
    });
    const afterResolution = ledgerState(f);
    expect(await (await f.apply(f.enter, "original-review")).json()).toEqual(firstReceipt);
    expect(await (await f.apply(select, "revised-review")).json()).toEqual(replacementReceipt);
    expect((await f.apply(select, "cannot-reopen-resolution")).status).toBe(409);
    expect(ledgerState(f)).toEqual(afterResolution);
  }));

test("a replacement claim is selected once and an unchanged selection does not append a fictitious transition", () =>
  using(async (f) => {
    expect((await f.apply(f.enter, "original-review")).status).toBe(200);
    const replacement = await f.publishResult("C-2");
    const select = { ...f.enter, result_claim: { claim_id: "C-2", version: 1 } };
    const response = await f.apply(select, "replacement-review");
    expect(response.status, await response.clone().text()).toBe(200);
    const receipt = await response.json();
    expect(receipt).toMatchObject({ problem: { result_claim: replacement.resultClaim } });
    const before = ledgerState(f);
    const duplicate = await f.apply(select, "unchanged-selection");
    expect(duplicate.status).toBe(409);
    expect(await duplicate.text()).toContain("already under review");
    expect(ledgerState(f)).toEqual(before);
    expect(await (await f.apply(select, "replacement-review")).json()).toEqual(receipt);
    expect(ledgerState(f)).toEqual(before);
  }));

test("an unavailable selection record can be replaced using freshly checked claim and disclosure sources", () =>
  using(async (f) => {
    expect((await f.apply(f.enter, "original-review")).status).toBe(200);
    const previous = f.sql
      .query("SELECT seq FROM events WHERE type='problem.result-review-started'")
      .get() as { seq: number };
    f.hide(`#${previous.seq}`);
    const before = ledgerState(f);
    const replacement = await f.apply(f.enter, "restore-current-selection");
    expect(replacement.status, await replacement.clone().text()).toBe(200);
    expect(await replacement.json()).toMatchObject({ problem: { result_claim: f.resultClaim } });
    expect(ledgerState(f).events).toHaveLength(before.events.length + 1);
    const closing = await f.publishClosing();
    const resolved = await f.apply(f.resolve, "resolve-restored-selection");
    expect(resolved.status, await resolved.clone().text()).toBe(200);
    expect(await readPublishedProblemResolution(f.db, PROBLEM, closing.seq + 1)).toMatchObject({
      result_claim: f.resultClaim,
    });
  }));

test("an identical selection committed after the first replay read returns its receipt instead of a no-op refusal", () =>
  using(async (f) => {
    expect((await f.apply(f.enter, "original-review")).status).toBe(200);
    await f.publishResult("C-2");
    const select = { ...f.enter, result_claim: { claim_id: "C-2", version: 1 } };
    let happened = false;
    let receipt: unknown;
    let expected: ReturnType<typeof ledgerState> | undefined;
    const db = {
      prepare(text: string) {
        const statement = f.db.prepare(text);
        if (happened || !text.includes("FROM idempotency i LEFT JOIN events e")) return statement;
        return {
          bind(...values: (string | number | null)[]) {
            const bound = statement.bind(...values);
            return {
              async first() {
                const before = await bound.first();
                happened = true;
                const winner = await f.apply(select, "same-selection-key");
                expect(winner.status, await winner.clone().text()).toBe(200);
                receipt = await winner.json();
                expected = ledgerState(f);
                return before;
              },
            };
          },
        };
      },
      batch: f.db.batch.bind(f.db),
    } as unknown as D1Database;
    const response = await f.apply(select, "same-selection-key", db);
    expect(happened).toBe(true);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual(receipt);
    if (expected === undefined) throw new Error("Replay race did not capture its committed state");
    expect(ledgerState(f)).toEqual(expected);
  }));

test("competing result selections cannot silently overwrite the captured review head", () =>
  using(async (f) => {
    expect((await f.apply(f.enter, "original-review")).status).toBe(200);
    await f.publishResult("C-2");
    const winner = await f.publishResult("C-3");
    const first = { ...f.enter, result_claim: { claim_id: "C-2", version: 1 } };
    const second = { ...f.enter, result_claim: { claim_id: "C-3", version: 1 } };
    let expected: ReturnType<typeof ledgerState> | undefined;
    const race = beforeLedgerBatch(f, async () => {
      const response = await f.apply(second, "winning-selection");
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({
        problem: { result_claim: winner.resultClaim },
      });
      expected = ledgerState(f);
    });
    const refused = await f.apply(first, "racing-selection", race.db);
    expect(race.happened()).toBe(true);
    expect(refused.status, await refused.clone().text()).toBe(409);
    if (expected === undefined)
      throw new Error("Selection race did not capture its committed state");
    expect(ledgerState(f)).toEqual(expected);
    const retry = await f.apply(first, "racing-selection");
    expect(retry.status, await retry.clone().text()).toBe(200);
  }));

for (const winner of ["selection", "resolution"] as const) {
  test(`a competing ${winner} leaves the losing result-review command without partial ledger effects`, () =>
    using(async (f) => {
      expect((await f.apply(f.enter, "original-review")).status).toBe(200);
      await f.publishResult("C-2");
      await f.publishClosing();
      const selection = { ...f.enter, result_claim: { claim_id: "C-2", version: 1 } };
      let expected: ReturnType<typeof ledgerState> | undefined;
      const race = beforeLedgerBatch(f, async () => {
        const response = await f.apply(
          winner === "selection" ? selection : f.resolve,
          "winning-command",
        );
        expect(response.status, await response.clone().text()).toBe(200);
        expected = ledgerState(f);
      });
      const response = await f.apply(
        winner === "selection" ? f.resolve : selection,
        "losing-command",
        race.db,
      );
      expect(race.happened()).toBe(true);
      expect(response.status, await response.clone().text()).toBe(409);
      if (expected === undefined)
        throw new Error("Lifecycle race did not capture its committed state");
      expect(ledgerState(f)).toEqual(expected);
      expect(snapshot(f).status).toBe(winner === "selection" ? "under-result-review" : "resolved");
    }));
}

for (const unavailable of ["claim", "disclosure", "sponsor"] as const) {
  test(`replacement review rechecks current ${unavailable} availability at publication`, () =>
    using(async (f) => {
      expect((await f.apply(f.enter, "original-review")).status).toBe(200);
      const replacement = await f.publishResult("C-2");
      let expected: ReturnType<typeof ledgerState> | undefined;
      const race = beforeLedgerBatch(f, () => {
        if (unavailable === "claim") f.hide(`#${replacement.claim.seq}`);
        else if (unavailable === "disclosure")
          f.sql
            .query("UPDATE directive_disclosure_targets SET invalidated = 1 WHERE claim_id = ?")
            .run("C-2");
        else
          f.sql
            .query("UPDATE sponsors SET tombstoned_at = ? WHERE sponsor_id = ?")
            .run(Date.now(), SPONSOR);
        expected = ledgerState(f);
      });
      const response = await f.apply(
        { ...f.enter, result_claim: { claim_id: "C-2", version: 1 } },
        "unavailable-replacement",
        race.db,
      );
      expect(race.happened()).toBe(true);
      expect(response.status, await response.clone().text()).toBe(409);
      if (expected === undefined)
        throw new Error("Availability race did not capture its changed state");
      expect(ledgerState(f)).toEqual(expected);
    }));
}

// ejsx.23: a result review that failed, and who decides where a problem is listed.

type LifecycleAction = Parameters<typeof applyPublicProblemGovernance>[3];
const FAILED: Extract<LifecycleAction, { action: "result-review-failed" }> = {
  action: "result-review-failed",
  result_claim: { claim_id: CLAIM, version: 1 },
  reason: "The finite argument assumes what it sets out to show.",
};
const CANONICAL = "P-CANONICAL";
const listingState = (f: Fixture) =>
  f.sql.query("SELECT status, unlisted, admission_mode FROM problems WHERE id = ?").get(PROBLEM);
const setListing = (f: Fixture, unlisted: 0 | 1, mode: ProblemAdmissionMode) =>
  f.sql
    .query("UPDATE problems SET unlisted = ?, admission_mode = ? WHERE id = ?")
    .run(unlisted, mode, PROBLEM);
const latestEvent = (f: Fixture) => {
  const row = f.sql
    .query(`SELECT e.type, c.payload_json FROM events e JOIN event_content c ON c.event_id = e.id
      WHERE e.problem_id = ? ORDER BY e.seq DESC LIMIT 1`)
    .get(PROBLEM) as { type: string; payload_json: string };
  return {
    type: row.type,
    event: ProblemGovernanceEventSchema.parse(JSON.parse(row.payload_json)),
  };
};
/** Everything a claim's standing is computed from. */
const scientificRows = (f: Fixture) =>
  ["claims", "claim_versions", "evidence", "reviews", "directive_disclosure_targets"].map((table) =>
    f.sql.query(`SELECT * FROM ${table} ORDER BY 1, 2, 3`).all(),
  );

// Every status against every command that moves a problem or its listing. A
// command that is missing here is refused and leaves the ledger as it was.
const MOVES: Record<string, Partial<Record<LifecycleAction["action"], string>>> = {
  "private-draft": {},
  sharpening: { retire: "retired", merge: "retired", list: "sharpening", unlist: "sharpening" },
  active: {
    "enter-result-review": "under-result-review",
    retire: "retired",
    merge: "retired",
    list: "active",
    unlist: "active",
  },
  dormant: {
    "enter-result-review": "under-result-review",
    retire: "retired",
    merge: "retired",
    list: "dormant",
    unlist: "dormant",
  },
  "under-result-review": {
    "result-review-failed": "active",
    resolve: "resolved",
    retire: "retired",
    merge: "retired",
    list: "under-result-review",
    unlist: "under-result-review",
  },
  resolved: { list: "resolved", unlist: "resolved" },
  retired: { list: "retired", unlist: "retired" },
};

for (const [status, moves] of Object.entries(MOVES)) {
  test(`from ${status}, exactly the listed commands move a problem`, () =>
    using(async (f) => {
      await f.seedProblem(CANONICAL);
      await f.publishFormulation(CANONICAL);
      // The review and its closing synthesis exist in every row, so a refusal
      // comes from the status and never from a missing result.
      await ready(f);
      const under = snapshot(f).status;
      expect(under).toBe("under-result-review");
      const commands: LifecycleAction[] = [
        f.enter,
        // Before the failed review, which makes the closing synthesis out of date.
        f.resolve,
        FAILED,
        { action: "retire", reason: "This line of work ends here." },
        { action: "list" },
        { action: "unlist" },
        { action: "merge", canonical_problem_id: CANONICAL },
      ];
      for (const [index, action] of commands.entries()) {
        f.sql.query("UPDATE problems SET status = ? WHERE id = ?").run(status, PROBLEM);
        setListing(f, action.action === "list" ? 1 : 0, "open");
        const to = moves[action.action];
        const before = ledgerState(f);
        const response = await f.apply(action, `edge-${index}`);
        const label = `${status} -> ${action.action}: ${await response.clone().text()}`;
        if (to === undefined) {
          expect([409, 422], label).toContain(response.status);
          expect(ledgerState(f), label).toEqual(before);
          continue;
        }
        expect(response.status, label).toBe(200);
        expect(snapshot(f).status, label).toBe(to);
        expect(latestEvent(f).event, label).toMatchObject({
          action: action.action,
          previous_status: status,
          problem: { status: to },
        });
      }
    }));
}

test("a failed result review returns the problem to active and names the claim and the reason", () =>
  using(async (f) => {
    expect((await f.apply(f.enter, "review")).status).toBe(200);
    const science = scientificRows(f);
    const response = await f.apply(FAILED, "review-failed");
    expect(response.status, await response.clone().text()).toBe(200);
    const receipt = await response.json();
    expect(ProblemReviewFailureResponseSchema.parse(receipt)).toMatchObject({
      reason: FAILED.reason,
      problem: { id: PROBLEM, status: "active", result_claim: f.resultClaim },
    });
    const recorded = latestEvent(f);
    expect(recorded.type).toBe("problem.result-review-failed");
    expect(recorded.event).toMatchObject({
      acting_principal: { type: "sponsor", id: SPONSOR },
      previous_status: "under-result-review",
      reason: FAILED.reason,
      problem: { status: "active", result_claim: f.resultClaim },
    });
    // The decision ends a review. What the claim is worth stays a matter of its record.
    expect(scientificRows(f)).toEqual(science);
    const after = ledgerState(f);
    expect(await (await f.apply(FAILED, "review-failed")).json()).toEqual(receipt);
    expect((await f.apply({ ...FAILED, reason: "Another." }, "review-failed")).status).toBe(409);
    expect((await f.apply(FAILED, "nothing-to-end")).status).toBe(409);
    expect(ledgerState(f)).toEqual(after);
    // The same result can be reviewed again; the first decision stays in the log.
    expect((await f.apply(f.enter, "review-again")).status).toBe(200);
    expect(snapshot(f).status).toBe("under-result-review");
    expect(await (await f.apply(FAILED, "review-failed")).json()).toEqual(receipt);
  }));

test("a closing synthesis from before the failure closes nothing", () =>
  using(async (f) => {
    await ready(f);
    expect((await f.apply(FAILED, "review-failed")).status).toBe(200);
    // The status alone is put back, so only the age of the synthesis can refuse it.
    f.sql.query("UPDATE problems SET status = 'under-result-review' WHERE id = ?").run(PROBLEM);
    const before = ledgerState(f);
    const response = await f.apply(f.resolve, "old-closing");
    expect(response.status, await response.clone().text()).toBe(422);
    expect(ledgerState(f)).toEqual(before);
  }));

test("the command must name the claim under review, and none when that cannot be read", () =>
  using(async (f) => {
    expect((await f.apply(f.enter, "review")).status).toBe(200);
    const before = ledgerState(f);
    const { result_claim: _claim, ...unnamed } = FAILED;
    for (const [key, action] of [
      ["unnamed", unnamed],
      ["other-claim", { ...FAILED, result_claim: { claim_id: "C-2", version: 1 } }],
      ["other-version", { ...FAILED, result_claim: { claim_id: CLAIM, version: 2 } }],
    ] as const) {
      const response = await f.apply(action, key);
      expect(response.status, key).toBe(409);
      expect(await response.text()).toContain(`${CLAIM}@1`);
      expect(ledgerState(f)).toEqual(before);
    }
    const started = f.sql
      .query("SELECT seq FROM events WHERE type = 'problem.result-review-started'")
      .get() as { seq: number };
    f.hide(`#${started.seq}`);
    // Hiding the entry moves the public cursor; the refused command must not.
    const hidden = ledgerState(f);
    const named = await f.apply(FAILED, "named-but-hidden");
    expect(named.status).toBe(409);
    expect(await named.text()).not.toContain(`${CLAIM}@1`);
    expect(ledgerState(f)).toEqual(hidden);
    const ended = await f.apply(unnamed, "not-named");
    expect(ended.status, await ended.clone().text()).toBe(200);
    expect(snapshot(f).status).toBe("active");
    const { event } = latestEvent(f);
    expect(event.problem).not.toHaveProperty("result_claim");
  }));

test("a review that began under an older statement can still be ended", () =>
  using(async (f) => {
    expect((await f.apply(f.enter, "review")).status).toBe(200);
    await f.publishFormulation(PROBLEM, 2);
    const response = await f.apply(FAILED, "ended-under-the-new-statement");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(latestEvent(f).event.problem).toMatchObject({
      status: "active",
      current_statement_version: 2,
      result_claim: f.resultClaim,
    });
  }));

for (const winner of ["another selection", "a resolution", "the sponsor's removal"] as const) {
  test(`${winner} that commits first leaves the failed review without effect`, () =>
    using(async (f) => {
      expect((await f.apply(f.enter, "review")).status).toBe(200);
      await f.publishResult("C-2");
      await f.publishClosing();
      let expected: ReturnType<typeof ledgerState> | undefined;
      const race = beforeLedgerBatch(f, async () => {
        if (winner === "the sponsor's removal")
          f.sql
            .query("UPDATE sponsors SET tombstoned_at = ? WHERE sponsor_id = ?")
            .run(Date.now(), SPONSOR);
        else {
          const response = await f.apply(
            winner === "a resolution"
              ? f.resolve
              : { ...f.enter, result_claim: { claim_id: "C-2", version: 1 } },
            "winner",
          );
          expect(response.status, await response.clone().text()).toBe(200);
        }
        expected = ledgerState(f);
      });
      const response = await f.apply(FAILED, "loser", race.db);
      expect(race.happened()).toBe(true);
      expect(response.status, await response.clone().text()).toBe(409);
      if (expected === undefined) throw new Error("The race captured no committed state");
      expect(ledgerState(f)).toEqual(expected);
    }));
}

for (const outcome of [202, 403] as const) {
  test(`a screen that answers ${outcome} leaves the review and the listing as they were`, () =>
    using(async (f) => {
      expect((await f.apply(f.enter, "review")).status).toBe(200);
      setListing(f, 1, "approval-required");
      const before = ledgerState(f);
      const seen: unknown[] = [];
      for (const action of [FAILED, { action: "list" }] as LifecycleAction[]) {
        const response = await applyPublicProblemGovernance(
          f.db,
          snapshot(f),
          SPONSOR,
          action,
          request(`screened-${action.action}`),
          {
            sponsorLimit: null,
            screen: async (_revision, _publication, _submitted, listed) => {
              seen.push(listed?.problem.statement);
              return new Response(null, { status: outcome });
            },
          },
        );
        expect(response.status).toBe(outcome);
        expect(ledgerState(f)).toEqual(before);
        expect(listingState(f)).toEqual({
          status: "under-result-review",
          unlisted: 1,
          admission_mode: "approval-required",
        });
      }
      // Only listing brings the statement to new readers, so only it is screened again.
      expect(seen).toEqual([undefined, "Exact public problem statement."]);
    }));
}

test("unlisting keeps the admission mode, and listing opens it unless the steward keeps it", () =>
  using(async (f) => {
    const steps = [
      ["unlist", {}, "approval-required", { unlisted: true, admission_mode: "approval-required" }],
      [
        "list",
        { keep_admission: true },
        "approval-required",
        { unlisted: false, admission_mode: "approval-required" },
      ],
      ["unlist", {}, "approval-required", { unlisted: true, admission_mode: "approval-required" }],
      ["list", {}, "approval-required", { unlisted: false, admission_mode: "open" }],
      ["unlist", {}, "open", { unlisted: true, admission_mode: "open" }],
      ["list", { keep_admission: true }, "open", { unlisted: false, admission_mode: "open" }],
    ] as const;
    setListing(f, 0, "approval-required");
    const science = scientificRows(f);
    const receipts: unknown[] = [];
    for (const [index, [name, extra, mode, expected]] of steps.entries()) {
      expect(listingState(f)).toMatchObject({ admission_mode: mode });
      const action = { action: name, ...extra } as LifecycleAction;
      const response = await f.apply(action, `listing-${index}`);
      expect(response.status, await response.clone().text()).toBe(200);
      const receipt = ProblemListingResponseSchema.parse(await response.json());
      expect(receipt.problem).toMatchObject({ status: "active", ...expected });
      receipts.push(receipt);
      expect(listingState(f)).toEqual({
        status: "active",
        unlisted: expected.unlisted ? 1 : 0,
        admission_mode: expected.admission_mode,
      });
      const recorded = latestEvent(f);
      expect(recorded.type).toBe(name === "list" ? "problem.listed" : "problem.unlisted");
      expect(recorded.event.problem).toMatchObject(expected);
      // The state that is already there is no change, and nothing is recorded.
      const settled = ledgerState(f);
      expect((await f.apply(action, `again-${index}`)).status).toBe(409);
      expect(ledgerState(f)).toEqual(settled);
    }
    const settled = ledgerState(f);
    for (const [index, [name, extra]] of steps.entries())
      expect(
        await (
          await f.apply({ action: name, ...extra } as LifecycleAction, `listing-${index}`)
        ).json(),
      ).toEqual(receipts[index]);
    expect(ledgerState(f)).toEqual(settled);
    expect(scientificRows(f)).toEqual(science);
  }));

for (const mode of ["invite-only", "archived-read-only"] as const) {
  test(`listing leaves an ${mode} problem closed`, () =>
    using(async (f) => {
      setListing(f, 1, mode);
      const response = await f.apply({ action: "list" }, "listing");
      expect(response.status, await response.clone().text()).toBe(200);
      const kept = { unlisted: false, admission_mode: mode };
      expect(ProblemListingResponseSchema.parse(await response.json()).problem).toMatchObject(kept);
      expect(latestEvent(f).event.problem).toMatchObject(kept);
      expect(listingState(f)).toEqual({ status: "active", unlisted: 0, admission_mode: mode });
    }));
}

for (const change of ["the listing", "the admission mode", "the sponsor's removal"] as const) {
  test(`${change} that changes first leaves a listing command without effect`, () =>
    using(async (f) => {
      setListing(f, 1, "approval-required");
      let expected: unknown;
      const state = () => ({ ...ledgerState(f), listing: listingState(f) });
      const race = beforeLedgerBatch(f, async () => {
        if (change === "the sponsor's removal")
          f.sql
            .query("UPDATE sponsors SET tombstoned_at = ? WHERE sponsor_id = ?")
            .run(Date.now(), SPONSOR);
        else {
          const response = await f.apply(
            change === "the listing"
              ? { action: "list", keep_admission: true }
              : { action: "set-admission-mode", mode: "open" },
            "winner",
          );
          expect(response.status, await response.clone().text()).toBe(200);
        }
        expected = state();
      });
      const response = await f.apply({ action: "list" }, "loser", race.db);
      expect(race.happened()).toBe(true);
      expect(response.status, await response.clone().text()).toBe(409);
      expect(state()).toEqual(expected as ReturnType<typeof state>);
    }));
}
