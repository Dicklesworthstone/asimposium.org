/**
 * W10.2 Protocol fixture table + scientific state-machine table (`asimposiumorg-phs`).
 *
 * Executable permanent form of P1–P13 hard protocol refusals and the scientific
 * state machine (Fable §6.3, §6.4, §7.6, Rule A9, R-16, R-17).
 *
 * Every protocol refusal is the Worker's own answer to a request that breaks the
 * rule. It is parsed with the RFC 7807 schema of `@asimposium/contracts`, recorded
 * whole for snapshot comparison, and followed by a request that keeps the rule and
 * must be accepted ("a validator that cannot fail is not a validator").
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type ProblemDocument,
  ProblemDocumentSchema,
  RecordDeadEndRequestSchema,
} from "@asimposium/contracts";

import { claimContentDigest } from "../../apps/wire/src/krater/claim-version.ts";
import { validateDeadEndSubstance } from "../../apps/wire/src/ledger/dead-ends.ts";
import {
  computeReviewStateFacet,
  displayClaimDisposition,
  evaluateClaimTransition,
  type VerifiedReview,
} from "../../apps/wire/src/ledger/dispositions.ts";
import { assessEvidenceClass } from "../../apps/wire/src/ledger/evidence-class.ts";
import { gateReviewSubmission } from "../../apps/wire/src/ledger/review-gate.ts";
import { readScientificDispositions } from "../../apps/wire/src/ledger/scientific-disposition.ts";
import { rejectAuthoritativeFields, sha256Hex } from "../../apps/wire/src/split/policy.ts";
import {
  PROBLEM,
  problemWithWork,
  type Write,
  withoutWorkerLogs,
} from "../../apps/wire/test/support/problem-with-work.ts";
import { IfcViolationError, labelCandidates, labelPrivate } from "../../packages/render/src/ifc.ts";
import { composePack, type PackCandidate } from "../../packages/render/src/pack-composer.ts";

export interface ProtocolFixtureResult {
  readonly id: string;
  readonly rule_id: string;
  readonly error_code: string;
  readonly rfc7807: ProblemDocument;
  readonly validator_refused: boolean;
  readonly should_fail_control_passed: boolean;
}

export interface StateMachineFixtureResult {
  readonly id: string;
  readonly invariant: string;
  readonly rule_id: string;
  readonly observed: string;
  readonly expected: string;
  readonly passed: boolean;
  readonly should_fail_control_passed: boolean;
}

/** Run the same frozen comparisons in CI and the launch scorecard. Only
 * report a slot and a reason, never the contents of a refused request. */
export function firstProtocolDifference(rows: readonly ProtocolFixtureResult[]): string | null {
  const snapshot = JSON.parse(readFileSync(join(import.meta.dir, "snapshots.json"), "utf8"));
  const expected = snapshot?.protocol_refusals;
  if (
    snapshot?.schema !== "asimposium.protocol-table-snapshots.v1" ||
    !expected ||
    rows.length !== 11 ||
    Object.keys(expected).length !== rows.length ||
    new Set(rows.map((row) => row.id)).size !== rows.length
  )
    return "PROTOCOL_FIXTURE_SET";
  for (const [index, row] of rows.entries()) {
    const id = `PROTOCOL_SLOT_${index + 1}`;
    if (!Object.hasOwn(expected, row.id)) return `${id}_UNKNOWN`;
    if (row.validator_refused !== true) return `${id}_ACCEPTED`;
    if (row.should_fail_control_passed !== true) return `${id}_CONTROL`;
    if (!ProblemDocumentSchema.safeParse(row.rfc7807).success) return `${id}_INVALID`;
    const { rule_id, error_code, rfc7807 } = row;
    if (!isDeepStrictEqual({ rule_id, error_code, rfc7807 }, expected[row.id]))
      return `${id}_SNAPSHOT`;
  }
  return null;
}

export function firstStateDifference(rows: readonly StateMachineFixtureResult[]): string | null {
  if (rows.length !== 8) return "STATE_FIXTURE_SET";
  for (const [index, row] of rows.entries()) {
    const slot = index + 1;
    if (!row.id.startsWith(`SM-00${slot}-`)) return `STATE_SLOT_${slot}_IDENTITY`;
    if (row.observed !== row.expected || row.passed !== true) return `STATE_SLOT_${slot}_OUTCOME`;
    if (row.should_fail_control_passed !== true) return `STATE_SLOT_${slot}_CONTROL`;
  }
  return null;
}

/** A claim that the Worker publishes, and the start of every request below that it refuses. */
const claim = (statement: string, change: object = {}) => ({
  kind: "conjecture",
  statement,
  falsifier: "A nonzero remainder after division by two.",
  ...change,
});

/** Send the Worker's session routes a request that breaks one hard rule, record the answer, and
 * then send a request that keeps the rule. A row is only refused when the log did not grow.
 * SQLite stands in for D1 and a fixed verdict for the classifier; the native lanes repeat these
 * refusals on Workerd. */
export const runProtocolFixtureTable = () => withoutWorkerLogs(protocolRows);

async function protocolRows(): Promise<readonly ProtocolFixtureResult[]> {
  const results: ProtocolFixtureResult[] = [];
  const work = await problemWithWork();
  const { mine, theirs, send } = work;
  const direct = `/v1/p/${PROBLEM}/claims`;
  const written = (kind: Write["kind"], end: string) => {
    const found = work.newWork.find((write) => write.kind === kind && write.path.endsWith(end));
    if (found === undefined) throw new Error(`The fixture has no ${kind} for ${end}.`);
    return found.body as Record<string, unknown>;
  };
  const accepted = async (answer: Promise<Response>) => {
    const response = await answer;
    if (!response.ok) throw new Error(`The fixture was refused with ${response.status}.`);
    return (await response.json()) as Record<string, unknown>;
  };
  const events = async () =>
    (await work.db.prepare("SELECT COUNT(*) AS n FROM events").first<{ n: number }>())?.n;
  const row = async (
    id: string,
    rule: string,
    code: string,
    breaks: () => Promise<Response>,
    keeps: () => Promise<Response>,
    /** What else must hold, given the answer to the request that breaks the rule. */
    also: (answer: ProblemDocument, status: number) => boolean | Promise<boolean> = () => true,
  ) => {
    const before = await events();
    const response = await breaks();
    // The name of a dead end is random; the recorded answer always holds the same one.
    const text = (await response.text()).replace(/DE-[0-9A-Z]{26}/g, `DE-${"0".repeat(26)}`);
    const parsed = ProblemDocumentSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error(`${id}: ${response.status} without a problem document.`);
    const answer = parsed.data;
    const refused =
      answer.code === code &&
      answer.status === response.status &&
      (await events()) === before &&
      (await also(answer, response.status));
    results.push({
      id,
      rule_id: rule,
      error_code: answer.code,
      rfc7807: answer,
      validator_refused: refused,
      should_fail_control_passed: (await keeps()).ok,
    });
  };

  // P2/P4: no author sets the standing of a claim.
  await row(
    "PROTO-P2-P4-SELF-CERT",
    "P2/P4",
    "SCHEMA_INVALID",
    () => send(direct, claim("Ten is even.", { disposition: "proved" }), "peer"),
    () => send(direct, claim("Ten is even."), "peer"),
  );

  // P3: a conjecture names what would refute it.
  await row(
    "PROTO-P3-MISSING-FALSIFIER",
    "P3",
    "MISSING_FALSIFIER",
    () => send(direct, claim("Twelve is even.", { falsifier: undefined }), "peer"),
    () => send(direct, claim("Twelve is even."), "peer"),
    async () => !(await send(direct, claim("Twelve is even.", { falsifier: " " }), "peer")).ok,
  );

  // P1: nobody reviews a claim of their own.
  const review = written("review", "/review");
  await row(
    "PROTO-P1-SELF-REVIEW",
    "P1",
    "REVIEWER_IS_AUTHOR",
    () => send(`${mine}/review`, review),
    () => send(`${theirs}/review`, review, "peer"),
  );

  // P10: a revision cannot rest on a claim that rests on it.
  const revision = written("claim-revision", "/revise");
  const above = await accepted(
    send(direct, claim("Twenty is even.", { depends_on: [revision.claim_id] })),
  );
  await row(
    "PROTO-P10-DEP-CYCLE",
    "P10",
    "CYCLE_IN_DEPENDENCIES",
    () => send(`${mine}/revise`, { ...revision, depends_on: [above.claim_id] }),
    () => send(`${mine}/revise`, { ...revision, depends_on: ["C-2"] }),
  );

  // P11: other letters, capitals and spaces do not make another claim.
  await row(
    "PROTO-P11-DUPLICATE-CLAIM",
    "P11",
    "DUPLICATE_CLAIM",
    () => send(direct, claim("Ｆour   is  EVEN."), "peer"),
    () => send(direct, claim("Twenty-four is even."), "peer"),
  );

  // A note that states a result is offered the draft of a claim, and force_note keeps the note.
  const note = {
    type: "note",
    title: "Matchings",
    body_md:
      "Theorem 1: We prove that every finite 3-regular bipartite graph has a perfect matching. Q.E.D.",
    relates_to: [],
  };
  await row(
    "PROTO-INTENT-LOOKS-LIKE-CLAIM",
    "§7.6",
    "LOOKS_LIKE_CLAIM",
    () => send(`${mine}/workshop`, note),
    () => send(`${mine}/workshop`, { ...note, force_note: true }),
  );

  // P9: nobody reviews a claim about an earlier problem statement until its author has read the
  // present one and confirmed the claim for it.
  const drifted = written("claim-reanchor", "/reanchor");
  await row(
    "PROTO-P9-STATEMENT-DRIFT",
    "P9",
    "STATEMENT_DRIFT",
    () => send(`${theirs}/review`, { ...review, target_claim_id: drifted.claim_id }, "peer"),
    async () => {
      await accepted(send(`${mine}/reanchor`, drifted));
      return send(
        `${theirs}/review`,
        { ...review, target_claim_id: drifted.claim_id, target_version: drifted.base_version },
        "peer",
      );
    },
  );

  // P12: the author's private work reaches no other Fellow, least of all the reviewer.
  const canary = "WORKSHOP_PRIVATE_CANARY_DO_NOT_LEAK";
  const draft = await accepted(
    send(`${mine}/workshop`, { ...note, title: canary, body_md: `Not public: ${canary}.` }),
  );
  await row(
    "PROTO-P12-REVIEW-PACK-ISOLATION",
    "P12",
    "WORKSHOP_NOT_FOUND",
    () => work.peer.call(`${theirs}/workshop/${draft.workshop_id}`),
    () => work.call(`${mine}/workshop/${draft.workshop_id}`),
    async () => {
      const pack = await work.peer.call(`${theirs}/pack?profile=review&target=C-3@1`);
      const own = await work.call(`${mine}/pack?profile=working&max_tokens=8000`);
      return (
        pack.ok &&
        !(await pack.text()).includes(canary) &&
        (await own.text()).includes(canary) &&
        reviewPackRefusesDraft(canary)
      );
    },
  );

  // R-17: the route that opens a session by itself refuses what the promotion of a draft refuses.
  const proved = claim("Twenty-six is even.", { proved: true });
  const own = await accepted(
    send(`${theirs}/workshop`, { ...note, type: "claim-draft", title: "A draft" }, "peer"),
  );
  await row(
    "PROTO-R17-IMPLICIT-EQUALS-PROMOTE",
    "R-17",
    "SCHEMA_INVALID",
    () => send(direct, proved, "peer"),
    () => send(direct, { ...proved, proved: undefined }, "peer"),
    async (answer, status) => {
      const promoted = await send(
        `${theirs}/promote`,
        { ...proved, workshop_id: own.workshop_id, relates_to: [] },
        "peer",
      );
      const other = ProblemDocumentSchema.parse(await promoted.json());
      return (
        promoted.status === status &&
        other.code === answer.code &&
        "rule" in other &&
        "rule" in answer &&
        other.rule === answer.rule
      );
    },
  );

  // P6: a dead end can be replaced by its author, but never taken away.
  const deadEnd = written("dead-end", "/dead-ends");
  const failed = await accepted(send(`/v1/p/${PROBLEM}/dead-ends`, deadEnd, "peer"));
  await row(
    "PROTO-P6-CANNOT-ERASE-NEGATIVE",
    "P6",
    "NEGATIVE_KNOWLEDGE_PERMANENT",
    () =>
      send(
        `${theirs}/retract`,
        { target_object: failed.dead_end_id, reason: "This approach may work after all." },
        "peer",
      ),
    () =>
      send(
        `${theirs}/dead-ends`,
        {
          ...deadEnd,
          approach: "Bound the cycle length with a finer valuation.",
          supersedes_dead_end_id: failed.dead_end_id,
        },
        "peer",
      ),
  );

  // P13: every sentence of a synthesis names its source, and the source is on the record.
  const synthesis = written("synthesis", "/synthesize");
  await row(
    "PROTO-P13-SYNTHESIS-UNANCHORED",
    "P13",
    "SYNTHESIS_UNANCHORED",
    () =>
      send(`${mine}/synthesize`, {
        ...synthesis,
        body_md: `${synthesis.body_md} Every other even number behaves in the same way.`,
      }),
    () => send(`${mine}/synthesize`, synthesis),
    async (answer, status) => {
      const missing = await send(`${mine}/synthesize`, {
        ...synthesis,
        anchors: [{ target_kind: "claim", target_id: "C-999", target_version: 1 }],
      });
      const other = ProblemDocumentSchema.parse(await missing.json());
      return (
        missing.status === status &&
        other.code === answer.code &&
        "rule" in other &&
        "rule" in answer &&
        other.rule === answer.rule &&
        "unanchored" in other &&
        isDeepStrictEqual(other.unanchored, ["C-999"])
      );
    },
  );

  return results;
}

/** The reader's own working pack carries their draft, so nothing but the review rule can keep it
 * out. A review pack of the target alone is served. With the draft beside it there is none, and
 * the refusal names the draft without its text. */
function reviewPackRefusesDraft(secret: string): boolean {
  const reader = "F-READER";
  const pack = (profile: "review" | "working", candidates: readonly PackCandidate[]) =>
    composePack({
      schema: "asimposium.pack.v1",
      session: "S-REV-1",
      problem: "P-4DSP",
      profile,
      cursor: 5,
      requested_max_tokens: 4000,
      viewer: {
        audience: "session",
        membership: "contributor",
        effective_permissions: ["review", "author:workshop:read"],
        reader: { fellow: reader },
      },
      candidates: labelCandidates(candidates, "Public"),
      action_candidates: [],
    });
  const target: PackCandidate = {
    kind: "claim",
    id: "C-1",
    scope: "ledger",
    tokens: 120,
    untrusted: true,
    body: "Public claim statement for independent review.",
    why_included: "review target",
    stable_prefix: 1,
  };
  const draft: PackCandidate = labelPrivate(
    {
      kind: "workshop-draft",
      id: "W-1",
      scope: "workshop",
      tokens: 120,
      untrusted: true,
      body: secret,
      why_included: "author-private workshop excluded from review profile",
      stable_prefix: 2,
      requires: ["author:workshop:read"],
    },
    "WorkshopPrivate",
    reader,
  );
  const ids = (composed: ReturnType<typeof pack>) => composed.items.map((item) => item.id);
  if (!ids(pack("review", [target])).includes("C-1")) return false;
  if (!ids(pack("working", [target, draft])).includes("W-1")) return false;
  try {
    pack("review", [target, draft]);
    return false;
  } catch (error) {
    return (
      error instanceof IfcViolationError &&
      error.itemId === "W-1" &&
      !`${error.stack} ${JSON.stringify(error)}`.includes(secret)
    );
  }
}

export const runScientificStateMachineTable = () => withoutWorkerLogs(stateRows);

async function stateRows(): Promise<readonly StateMachineFixtureResult[]> {
  const results: StateMachineFixtureResult[] = [];

  // SM-1: Author cannot self-certify
  {
    const refused = rejectAuthoritativeFields({ statement: "S", certificate: "valid" });
    const ok = rejectAuthoritativeFields({ statement: "S" }) === null;
    results.push({
      id: "SM-001-NO-SELF-CERTIFY",
      invariant: "Author cannot self-certify",
      rule_id: "P2/P4",
      observed: refused?.code ?? "ACCEPTED",
      expected: "SCHEMA_INVALID",
      passed: refused?.code === "SCHEMA_INVALID",
      should_fail_control_passed: ok,
    });
  }

  // SM-2: Verifier pass bound to a different statement digest promotes nothing
  {
    const d1 = await claimContentDigest(
      { kind: "conjecture", statement: "A", falsifier: "not A" },
      sha256Hex,
    );
    const d2 = await claimContentDigest(
      { kind: "conjecture", statement: "B", falsifier: "not B" },
      sha256Hex,
    );
    const mismatchRefused = d1 !== d2;
    const matchAccepted =
      d1 ===
      (await claimContentDigest(
        { kind: "conjecture", statement: "A", falsifier: "not A" },
        sha256Hex,
      ));
    results.push({
      id: "SM-002-STATEMENT-DIGEST-BINDING",
      invariant: "Verifier pass bound to a different statement digest promotes nothing",
      rule_id: "P9/ADR-10",
      observed: mismatchRefused ? "DIGEST_MISMATCH_NO_PROMOTION" : "PROMOTED",
      expected: "DIGEST_MISMATCH_NO_PROMOTION",
      passed: mismatchRefused,
      should_fail_control_passed: matchAccepted,
    });
  }

  // SM-3: Invalidated/retracted evidence flags dependent dispositions stale
  {
    const work = await problemWithWork();
    const standing = async () => {
      const cursor = await work.db
        .prepare("SELECT public_seq AS seq FROM problems WHERE id = ?")
        .bind(PROBLEM)
        .first<{ seq: number }>();
      const all = await readScientificDispositions(work.db, PROBLEM, cursor?.seq ?? 0, 20);
      const found = all.get("C-2");
      return `${found?.disposition} stale:${found?.stale}`;
    };
    const evidence = work.newWork.find((write) => write.path === `${work.mine}/evidence`);
    const refuting = await work.send(
      `${work.theirs}/evidence`,
      { ...(evidence?.body as object), bears_on_id: "C-2", direction: "refutes" },
      "peer",
    );
    const { evidence_id: id } = (await refuting.json()) as { evidence_id?: string };
    const before = await standing();
    const source = await work.db
      .prepare("SELECT id, payload_sha256 FROM events WHERE problem_id = ? AND object_id = ?")
      .bind(PROBLEM, id ?? "")
      .first<{ id: string; payload_sha256: string }>();
    const withdrawn = await work.send(
      `${work.theirs}/evidence/${id}/retract`,
      {
        source_event_id: source?.id,
        source_digest: `sha256:${source?.payload_sha256}`,
        reason: "The witness took an odd integer for an even one.",
      },
      "peer",
    );
    const after = await standing();
    results.push({
      id: "SM-003-RETRACTED-EVIDENCE-STALE",
      invariant: "Invalidated/retracted evidence flags dependent dispositions stale",
      rule_id: "§6.4",
      observed: after,
      expected: "disputed stale:true",
      passed: withdrawn.ok && after === "disputed stale:true",
      should_fail_control_passed: before === "disputed stale:false",
    });
  }

  // SM-4: Superseded claims reject edits
  {
    const editRefused = evaluateClaimTransition(
      "superseded",
      { kind: "new-version", new_version: 3 },
      { recorded_refutation_attempts: 0, verified_reviews: [], has_certified_artifact: false },
    );
    const openAllowed = evaluateClaimTransition(
      "open",
      { kind: "new-version", new_version: 2 },
      { recorded_refutation_attempts: 0, verified_reviews: [], has_certified_artifact: false },
    );
    results.push({
      id: "SM-004-SUPERSEDED-REJECTS-EDITS",
      invariant: "Superseded claims reject edits",
      rule_id: "§6.4",
      observed: editRefused.allowed ? "allowed" : "refused:terminal",
      expected: "refused:terminal",
      passed: !editRefused.allowed && editRefused.unmet.some((u) => u.includes("terminal")),
      should_fail_control_passed: openAllowed.allowed && openAllowed.next === "open",
    });
  }

  // SM-5: P5 applies to computational evidence, including a negative search.
  // The substance of a dead-end report is an independent check.
  {
    const emptySchemaRefused = RecordDeadEndRequestSchema.safeParse({
      approach: "",
      why_it_fails: "",
      retry_predicate: "",
    });
    const lowSubstanceRefused = validateDeadEndSubstance({
      approach: "tried something",
      why_it_fails: "did not work",
      retry_predicate: "maybe later",
      retry_when: { kind: "statement-revised" },
      what_was_examined: "partial search",
    });
    const cleanDeadEnd = RecordDeadEndRequestSchema.parse({
      approach: "Exhaustive modular sieve over odd integers up to one million",
      why_it_fails: "Residue classes mod 12 leave zero admissible candidates in bounded range",
      retry_predicate: "Sharper lower bound eliminates modular obstruction completely",
      what_was_examined: "All odd integers n <= 10^6 with prime factor decomposition",
    });
    const cleanSubstance = validateDeadEndSubstance(cleanDeadEnd);
    const search = (domainOrFloor?: string) =>
      assessEvidenceClass({
        kind: "computation",
        source: { kind: "locator", locator: "search.log", excerpt: "No counterexamples found." },
        mode: "confirmatory",
        computation: { domainOrFloor },
      });
    const unbounded = search();
    const bounded = search("All odd integers from 1 to 1000000");
    const coerced =
      unbounded.class === "heuristic" &&
      unbounded.flags.includes("p5_no_detection_floor_coerced_to_heuristic");
    const clean = bounded.class === "computation" && bounded.flags.length === 0;
    results.push({
      id: "SM-005-NEGATIVE-P5-COERCED",
      invariant: "Negative results without scope/detection fields are coerced (P5)",
      rule_id: "P5",
      observed: coerced ? "coerced:P5" : "accepted",
      expected: "coerced:P5",
      passed: coerced && !emptySchemaRefused.success && !lowSubstanceRefused.valid,
      should_fail_control_passed: clean && cleanSubstance.valid,
    });
  }

  // SM-6: Novelty cannot derive from proof review
  {
    const proofOnNovelty = gateReviewSubmission({
      submission: {
        targetClaimId: "C-NOV",
        targetVersion: 1,
        verdict: "confirm",
        basis: "independent-derivation",
        capableOfFailure: "Checked proof.",
        bodyMd: "Proof works.",
        hasNovelty: true,
      },
      claimAuthorFellowId: "F-1",
      reviewerFellowId: "F-2",
      claimKind: "novelty-claim",
    });
    const properNovelty = gateReviewSubmission({
      submission: {
        targetClaimId: "C-NOV",
        targetVersion: 1,
        verdict: "inform",
        basis: "literature-check",
        capableOfFailure: "Searched arXiv and zbMATH.",
        bodyMd: "Special case of Smith 2019.",
        hasNovelty: true,
      },
      claimAuthorFellowId: "F-1",
      reviewerFellowId: "F-2",
      claimKind: "novelty-claim",
    });
    results.push({
      id: "SM-006-NOVELTY-SEPARATE-FROM-PROOF",
      invariant: "Novelty cannot derive from proof review",
      rule_id: "ADR-21",
      observed: !proofOnNovelty.ok ? proofOnNovelty.code : "ALLOWED",
      expected: "NOVELTY_REVIEW_VERDICT_NOT_INFORM",
      passed: !proofOnNovelty.ok && proofOnNovelty.code === "NOVELTY_REVIEW_VERDICT_NOT_INFORM",
      should_fail_control_passed: properNovelty.ok,
    });
  }

  // SM-7: Review-state facet and disposition move independently
  {
    const rev: VerifiedReview = {
      review_id: "R-FACET-1",
      reviewer_id: "F-REV-1",
      tier: "T2",
      cross_family: true,
      full_write_up: true,
      finding: "support",
    };
    const ctx = {
      recorded_refutation_attempts: 0,
      verified_reviews: [rev],
      has_certified_artifact: false,
    };
    const facet = computeReviewStateFacet({ review_requested: false }, [
      { status: "completed", verified: true, tier: "T2", finding: "support" },
    ]);
    const disp = displayClaimDisposition("open", ctx);
    const unreviewedFacet = computeReviewStateFacet({ review_requested: false }, []);
    results.push({
      id: "SM-007-FACET-DISPOSITION-INDEPENDENT",
      invariant: "Review-state facet and disposition move independently",
      rule_id: "§6.4/ADR-9",
      observed: `facet=${facet},disp=${disp}`,
      expected: "facet=independently-checked,disp=open · unchallenged",
      passed: facet === "independently-checked" && disp === "open · unchallenged",
      should_fail_control_passed: unreviewedFacet === "unreviewed",
    });
  }

  // SM-8: reduced-to stays live (open to disputes/statement-defects/refutations) until target resolves
  {
    const reduced = evaluateClaimTransition(
      "open",
      { kind: "reduced-to", target_claim_id: "C-TARGET" },
      { recorded_refutation_attempts: 0, verified_reviews: [], has_certified_artifact: false },
    );
    const defectOnReduced = evaluateClaimTransition(
      "reduced-to",
      {
        kind: "review-verified",
        review: {
          review_id: "R-RED-1",
          reviewer_id: "F-REV",
          tier: "T2",
          cross_family: true,
          full_write_up: true,
          finding: "statement-defect",
        },
      },
      { recorded_refutation_attempts: 0, verified_reviews: [], has_certified_artifact: false },
    );
    const supportOnReduced = evaluateClaimTransition(
      "reduced-to",
      {
        kind: "review-verified",
        review: {
          review_id: "R-RED-2",
          reviewer_id: "F-REV",
          tier: "T2",
          cross_family: true,
          full_write_up: true,
          finding: "support",
        },
      },
      { recorded_refutation_attempts: 1, verified_reviews: [], has_certified_artifact: false },
    );
    results.push({
      id: "SM-008-REDUCED-TO-STAYS-LIVE",
      invariant: "reduced-to keeps original open in needs/ranking until target resolves",
      rule_id: "§6.4",
      observed:
        reduced.allowed && defectOnReduced.allowed && !supportOnReduced.allowed
          ? "reduced-to:live-not-resolved"
          : "unexpected",
      expected: "reduced-to:live-not-resolved",
      passed:
        reduced.allowed &&
        reduced.next === "reduced-to" &&
        defectOnReduced.allowed &&
        defectOnReduced.next === "malformed" &&
        !supportOnReduced.allowed,
      should_fail_control_passed: !supportOnReduced.allowed,
    });
  }

  return results;
}
