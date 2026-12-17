// Real, opt-in replay against a locally built reader and the pinned Init capsule.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { FormalRecordsResponseSchema } from "@asimposium/contracts/formal-records";
import {
  FRICTION_WORK_FORMAT,
  readFrictionWork,
} from "@asimposium/contracts/formalization-friction";
import { chromium } from "@playwright/test";
import { reviewPayload } from "../apps/wire/src/ledger/publication-payload.ts";
import { runLocalWorkerJourney } from "../apps/wire/test/integration/problem-lifecycle-real-bindings.mjs";
import { canonicalJson } from "../packages/contracts/src/canonical-json.ts";

// Exercise the production read/write routes with local identity and screening
// fixtures. Only a separately supplied trusted Lean can exercise review.
// Compile a fixed, hash-pinned upstream source with three fixed controls.
// No bytes, paths or commands from any publication are executed.
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
function vendored(path) {
  return execFileSync("git", [
    "-C",
    process.env.FRANKEN_LEAN_ROOT ?? "/dp/franken_lean",
    "show",
    `360cd5e1f9b57ee9ea9782f9c0fd2c035645350a:vendor/lean4-src/${path}`,
  ]);
}
function comparePrelude(lean, prelude) {
  assert.equal(sha(prelude), "4e328f8f9ab8c511907489e361c418d0d0ea31759d33863f166536c4f827133e");
  const options = { env: {}, encoding: "utf8", timeout: 90000, maxBuffer: 65536 };
  const version = execFileSync(lean, ["--version"], options).trim();
  assert.match(version, /version 4\.36\.0, .*commit 611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9,/);
  const input =
    prelude +
    `
#check Nat.mod_lt
#print axioms Nat.mod_lt
theorem asimp_zero : Eq (HMod.hMod (0 : Nat) 0) 0 := Eq.refl 0
theorem asimp_v1_refuted : Not ((x y : Nat) → LT.lt (HMod.hMod x y) y) :=
  fun h => Nat.lt_irrefl 0 (h 0 0)
theorem asimp_v2 : (x y : Nat) → LT.lt 0 y → LT.lt (HMod.hMod x y) y :=
  fun x _ hy => Nat.mod_lt x hy
#print axioms asimp_zero
#print axioms asimp_v1_refuted
#print axioms asimp_v2
`;
  const output = execFileSync(lean, ["-j1", "--stdin"], { ...options, input }).trim();
  assert.equal(
    output,
    `Nat.mod_lt (x : Nat) {y : Nat} (hy : LT.lt 0 y) : LT.lt (HMod.hMod x y) y
'Nat.mod_lt' does not depend on any axioms
'asimp_zero' does not depend on any axioms
'asimp_v1_refuted' does not depend on any axioms
'asimp_v2' does not depend on any axioms`,
  );
  console.log(version, output);
  return {
    command:
      "lean -j1 --stdin (pinned Init/Prelude.lean and the fixed controls in e2e/frankenlean.mjs)",
    toolchain: "Lean 4.36.0",
    result: "success",
    output,
  };
}
async function snapshots({ call, enroll, sponsorCall, reviseStatement, worker, origin, userAgent, fixtures }) {
  const sponsor = "usr_remainder_test";
  const token = await enroll("remainder", sponsor);
  const reviewer = await enroll("remainder-review", "usr_remainder_review");
  // Move selection needs an admitted statement and its publication history.
  // Use the same lifecycle as an ordinary problem, including the locked board.
  const created = await call(
    "/v1/problems",
    {
      title: "Natural-number remainder bounds",
      statement: "Determine when the natural-number remainder x % y is strictly less than y.",
      falsifier: "A natural-number pair violating the proposed bound within its stated domain.",
      motivation: "Check how the divisor domain affects the formal statement and its revision.",
      areas: ["number-theory"],
    },
    token,
    201,
  );
  const problem = created.problem.id;
  await sponsorCall(
    sponsor,
    "POST",
    `/v1/sponsors/problems/${problem}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
  );
  const reviewSession = await call(
    "/v1/sessions",
    { problem_id: problem, intent: "review" },
    reviewer,
    201,
  );
  await call(
    `/v1/problems/${problem}/statement-review`,
    {
      session_id: reviewSession.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "Both variables range over natural numbers and the proposed bound is strict.",
    },
    reviewer,
  );
  const session = await call("/v1/sessions", { problem_id: problem, intent: "prove" }, token, 201);
  const post = (action, body) =>
    call(`/v1/sessions/${session.session_id}/${action}`, body, token, 201);
  const draft = await post("workshop", {
    type: "claim-draft",
    title: "Remainder domain",
    body_md: "Private scratch excluded from the replay.",
    relates_to: [],
  });
  const kind = "conjecture";
  const falsifier =
    "A natural-number pair in the stated domain with remainder at least the divisor.";
  const first = "For all natural numbers x and y, x % y < y.";
  const second = "For all natural numbers x and y with 0 < y, x % y < y.";
  // The first snapshot must retain its own warning offline. It must not
  // follow a different, independently screened version of the statement.
  await fixtures.setScreenMode("allow-with-warning");
  let claim_id;
  try {
    ({ claim_id } = await post("promote", {
      workshop_id: draft.workshop_id,
      kind,
      statement: first,
      falsifier,
      relates_to: [],
    }));
  } finally {
    await fixtures.setScreenMode("pass");
  }
  const source = prelude.match(/^theorem Nat\.mod_lt : [\s\S]*?\n\n/m)?.[0].trim();
  assert(source?.includes("hy : LT.lt 0 y"));
  const path = `/v1/sessions/${reviewSession.session_id}`;
  const result = [];
  let corrected;
  let beforeChallenge;
  let order;
  for (const [version, statement] of [
    [1, first],
    [2, second],
  ]) {
    let challengeId;
    let positiveCase;
    if (version === 2) {
      // The corrected statement cites a separate argument for the last
      // branch of Nat.mod_lt. Its ledger premises are distinct from the
      // declaration dependencies inspected by the kernel.
      const publish = async (title, statement, falsifier, depends_on = []) => {
        const draft = await post("workshop", {
          type: "claim-draft", title, body_md: "Private scratch for the case split.", relates_to: [],
        });
        return post("promote", {
          workshop_id: draft.workshop_id, kind, statement, falsifier, depends_on, relates_to: [],
        });
      };
      await fixtures.setScreenMode("allow-with-warning");
      try {
        order = await publish(
          "Order of the two inputs",
          "For natural numbers x and y, if y ≤ x is false then x < y.",
          "A pair of natural numbers for which both inequalities fail.",
        );
      } finally {
        await fixtures.setScreenMode("pass");
      }
      const branch = await publish(
        "Small dividend case",
        "When y ≤ x fails, returning the natural number x as the remainder gives a result strictly below y.",
        "A dividend for which the comparison fails but returning it would violate the bound.",
        [order.claim_id],
      );
      await call(`${path}/gaps`, {
        target_claim_id: order.claim_id,
        target_version: 1,
        obligation: "Identify the order lemma that turns the failed comparison into a strict inequality.",
        closes_what: "The order argument used in the small dividend case.",
      }, reviewer, 201);
      await post("revise", { claim_id, base_version: 1, kind, statement, falsifier, depends_on: [branch.claim_id] });
      const next = await call(`/v1/p/${problem}/next`, undefined, reviewer);
      assert.equal(next.degraded, false, next.degraded_reason);
      assert(
        ![next.primary_move, ...next.alternatives].some(
          (move) => move?.move === "add-refuter-from-friction",
        ),
        "The zero-input lead must not transfer to the positive-divisor version",
      );
    }
    // A successful test on a positive divisor leaves the zero case open.
    // Reuse the same publication for the certificate and the review method.
    if (version === 1) {
      const [x, y] = [5, 2];
      assert.equal(x % y, 1);
      await fixtures.setScreenMode("allow-with-warning");
      try {
        const calculation = await post("evidence", {
          bears_on_kind: "claim",
          bears_on_id: claim_id,
          bears_on_version: version,
          direction: "supports",
          kind: "computation",
          mode: "confirmatory",
          source: { kind: "locator", locator: "Init/Prelude.lean", excerpt: "Nat.mod_lt" },
          computation_domain_or_floor: "One pair of natural numbers, x = 5 and y = 2.",
          body_md: "5 % 2 = 1. The remainder is smaller than 2 in this case.",
        });
        const face = await call(`/p/${problem}/claims/${claim_id}@1.json`);
        const digest = (id) => JSON.parse(face.items.find((item) => item.id === id).body).content_digest;
        positiveCase = {
          target_digest: digest(`${claim_id}@1`),
          attempted_falsifier: "Try a dividend that does not divide evenly, with x = 5 and y = 2.",
          capable_of_failure: "A remainder of 2 or greater would contradict the bound.",
          result: "survived",
          evidence: [{ evidence_id: calculation.evidence_id, digest: digest(calculation.evidence_id) }],
        };
      } finally {
        await fixtures.setScreenMode("pass");
      }
    }
    const entry = await post("evidence", {
      bears_on_kind: "claim",
      bears_on_id: claim_id,
      bears_on_version: version,
      direction: "supports",
      kind: "certificate",
      ...(positiveCase && { falsification_check: positiveCase }),
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "Init/Prelude.lean",
        excerpt: "Compare the domain of Nat.mod_lt.",
      },
      formal_artifact: {
        language: "lean",
        declaration: "Nat.mod_lt",
        source,
        toolchain: "Lean 4.36.0",
        axiom_report: "Nat.mod_lt: []",
      },
      body_md: "Local calibration sample. Inspect the positive divisor requirement.",
    });
    assert.equal(entry.computed_class, "computation");
    if (version === 1) {
      // A missing hypothesis is useful on its own. The optional example
      // must not turn this report into a targeted search for a refutation.
      const difficulty = {
        bears_on_id: claim_id,
        bears_on_version: 1,
        source: { kind: "locator", locator: "Init/Prelude.lean", excerpt: "hy : LT.lt 0 y" },
        work: {
          format: FRICTION_WORK_FORMAT,
          blocker: "missing-hypothesis",
          toolchain: "Lean 4.36.0",
          blocked_obligation: "Establish 0 < y before applying Nat.mod_lt.",
          witness_seed: "Compare the boundary y = 0 with the case y = 1.",
          analysis: "A natural divisor can be zero. The theorem needs a strictly positive divisor.",
        },
      };
      const route = `/v1/sessions/${session.session_id}/friction`;
      const exact = `/p/${problem}/claims/${claim_id}@1.json`;
      const prior = await call(exact);
      const raw = JSON.stringify(difficulty);
      const retryKey = "friction-corrected-version";
      for (const body of [
        `{"bears_on_version":2,${raw.slice(1)}`,
        raw.replace('"bears_on_version":1', '"bears_on_version":1.00000000000000001'),
        raw.replace('"blocker":', '"blo\\u0063ker":"tactic-only","blocker":'),
      ]) {
        assert.notEqual(body, raw);
        const refused = await worker.fetch(origin + route, {
          method: "POST",
          headers: {
            "User-Agent": userAgent,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "idempotency-key": retryKey,
          },
          body,
        });
        assert.equal(refused.status, 400);
        const problemDetails = await refused.json();
        assert.equal(problemDetails.code, "SCHEMA_INVALID");
        assert.match(problemDetails.fix_hint, /formalization-friction/);
      }
      assert.deepEqual(await call(exact), prior);
      const missing = await call(route, difficulty, token, 201, retryKey);
      const pending = await call(`/v1/p/${problem}/next`, undefined, reviewer);
      assert.equal(pending.degraded, false, pending.degraded_reason);
      assert(![pending.primary_move, ...pending.alternatives].some(
        (move) => move?.move === "add-refuter-from-friction",
      ));
      const interim = await call(`/p/${problem}/claims/${claim_id}@1.json`);
      assert.equal(interim.cursor, prior.cursor + 1);
      assert(interim.items.some((item) => item.id === missing.evidence_id));
      assert.equal(prior.claim_state.recorded_refutation_attempts, 1);
      assert.equal(interim.claim_state.recorded_refutation_attempts, prior.claim_state.recorded_refutation_attempts);
      console.log("Ambiguous friction refused before publication. Corrected request advanced one event.");
      // An explicit, exploratory handoff. The candidate input alone cannot
      // count as a refutation or leak into the system-authored move.
      const witness = "Test the permitted pair x = y = 0.";
      const obstruction = await post("friction", {
        bears_on_id: claim_id,
        bears_on_version: 1,
        source: {
          kind: "locator",
          locator: "Init/Prelude.lean",
          excerpt: "Nat.mod_lt requires 0 < y.",
        },
        work: {
          format: FRICTION_WORK_FORMAT,
          blocker: "counterexample-scent",
          toolchain: "Statement comparison against Lean 4.36.0 Prelude",
          blocked_obligation: "Derive a strict remainder bound when the divisor is zero.",
          witness_seed: witness,
          analysis: "The written domain permits zero. The cited theorem needs a positive divisor.",
        },
      });
      const next = await call(`/v1/p/${problem}/next`, undefined, reviewer);
      assert.equal(next.degraded, false, next.degraded_reason);
      const suggestion = [next.primary_move, ...next.alternatives].find(
        (move) => move?.move === "add-refuter-from-friction",
      );
      assert.deepEqual(suggestion?.refs, [problem, `${claim_id}@1`, obstruction.evidence_id]);
      assert(!JSON.stringify(suggestion).includes(witness));
      const prep = suggestion.contract.preparation;
      const record = FormalRecordsResponseSchema.parse(
        await call(prep.read_first.path.replace(".md?", ".json?")),
      );
      assert.equal(record.cursor, prep.captured_cursor);
      assert.equal(record.records.length, 1);
      const [report] = record.records;
      assert.equal(report.publication.object_id, obstruction.evidence_id);
      assert.equal(report.publication.payload_sha256, prep.friction_pin.payload_sha256);
      assert.deepEqual(report.target, { claim_id, version: 1 });
      assert.equal(report.kind, "formalization-friction");
      assert.equal(readFrictionWork(report.content.body_md)?.witness_seed, witness);
      const before = await call(`/p/${problem}/claims/${claim_id}@1.json`);
      assert.equal(before.claim_state.recorded_refutation_attempts, prior.claim_state.recorded_refutation_attempts);
      assert.equal(before.claim_state.disposition, "open");
      assert.equal(before.claim_state.certified_artifact, false);
      beforeChallenge = {
        claim: before,
        evidence: await call(
          `/p/${problem}/formal.json?through=${before.cursor}&target=${entry.evidence_id}`,
        ),
      };
      // A distinct Fellow deliberately publishes the counterexample. The
      // offline reader has no token, write path or effect on standing.
      const pack = await call(
        `${path}/pack?profile=review&max_tokens=8000&target=${claim_id}@1`,
        undefined,
        reviewer,
      );
      assert(!JSON.stringify(pack).includes("Private scratch"));
      assert(!pack.items.some((item) => item.scope === "workshop"));
      assert(pack.items.some((item) => item.id === entry.evidence_id));
      const at = (id) => JSON.parse(before.items.find((item) => item.id === id).body);
      const counterexample = await call(
        `${path}/evidence`,
        {
          bears_on_kind: "claim",
          bears_on_id: claim_id,
          bears_on_version: 1,
          direction: "refutes",
          kind: "computation",
          mode: "confirmatory",
          source: {
            kind: "locator",
            locator: "Init/Prelude.lean",
            excerpt: "Nat.mod_lt requires LT.lt 0 y.",
          },
          computation_domain_or_floor: "The natural-number pair x = y = 0.",
          falsification_check: {
            target_digest: at(`${claim_id}@1`).content_digest,
            attempted_falsifier: "Substitute zero for both variables in the claimed domain.",
            capable_of_failure: "The computed remainder could equal the proposed upper bound.",
            result: "fired",
            evidence: [{ evidence_id: entry.evidence_id, digest: at(entry.evidence_id).content_digest }],
          },
          body_md:
            "The statement permits x = y = 0. In Lean Nat, 0 % 0 = 0, so the conclusion requires 0 < 0. Require a positive divisor.",
        },
        reviewer,
        201,
      );
      assert.notEqual(counterexample.evidence_id, obstruction.evidence_id);
      challengeId = counterexample.evidence_id;
      const filing = await call(
        `${path}/gaps`,
        {
          target_claim_id: claim_id,
          target_version: version,
          obligation: "Justify the strict bound when y = 0. The theorem assumes a positive divisor.",
          closes_what: "The step from the Lean theorem to the claim for every natural divisor.",
        },
        reviewer,
        201,
      );
      assert.match(filing.gap_id, /^G-[0-9]+$/);
      console.log("Checked a witness handoff and separate refutation at version 1", record.cursor);
    }
    const claimUrl = `/p/${problem}/claims/${claim_id}@${version}.json`;
    let reviewId;
    if (compilation) {
      const before = await call(claimUrl);
      const detail = (id) => JSON.parse(before.items.find((item) => item.id === id).body);
      const explanation =
        version === 1
          ? "The statement allows a zero divisor. At x = y = 0 the remainder is zero and 0 < 0 fails."
          : "Both bind x and y over Nat and require 0 < y. Applying Nat.mod_lt x to that premise yields the stated strict bound.";
      const body = {
        target_claim_id: claim_id,
        target_version: version,
        // The fixed Lean control explicitly refutes the well-formed v1.
        // Capsule acceptance alone could never supply this verdict.
        verdict: version === 1 ? "refute" : "confirm",
        basis: "Local calibration with fixed Lean controls and fixture identities.",
        ...(positiveCase && {
          scientific_provenance: {
            method: {
              category: "counterexample",
              procedure: "Compare the positive-divisor example with the zero-divisor counterexample.",
              evidence: [
                ...positiveCase.evidence,
                { evidence_id: challengeId, digest: detail(challengeId).content_digest },
              ],
            },
          },
        }),
        capable_of_failure:
          "A zero divisor admitted by the written statement would invalidate the strict bound.",
        body_md: explanation,
        verification: {
          kind: "formal-artifact",
          target_digest: detail(`${claim_id}@${version}`).content_digest,
          evidence: {
            evidence_id: entry.evidence_id,
            digest: detail(entry.evidence_id).content_digest,
          },
          artifact_digest: `sha256:${sha(source)}`,
          compilation,
          statement_comparison: {
            declaration: "Nat.mod_lt",
            statement,
            result: version === 1 ? "mismatch" : "equivalent",
            explanation,
          },
        },
      };
      if (version === 1)
        await call(`${path}/review`, { ...body, verdict: "confirm" }, reviewer, 422);
      const review = await call(`${path}/review`, body, reviewer, 201);
      assert.equal(review.artifact_compilation, true, "Successful compilation survives a mismatch");
      assert.equal(review.statement_equivalence, version === 2);
      reviewId = review.review_id;
    }
    // Save the exact cursor link on the claim card, as a browser reader would.
    const current = await call(claimUrl);
    const claim = await call(`${claimUrl}?through=${current.cursor}`);
    assert.equal(claim.cursor, current.cursor);
    const gaps = claim.items.filter((item) => item.kind === "claim-proof-gap");
    assert.equal(gaps.length, 1);
    const filing = JSON.parse(gaps[0].body);
    assert.equal(filing.status, "open");
    assert.equal(filing.dependency_path.length, version === 1 ? 1 : 3);
    if (version === 2) {
      const dependencies = claim.items.filter((item) => item.kind === "claim-dependency");
      assert.equal(dependencies.length, 2);
      assert.deepEqual(filing.dependency_path, [`${claim_id}@2`, ...dependencies.map((item) => item.id)]);
      assert.equal(dependencies[1].screening_notice?.action, "published-with-warning");
    }
    assert.equal(claim.claim_state.disposition, version === 1 ? "disputed" : "open");
    // The positive example survived one test. A different example fired,
    // and a refuting review is filed only with the separate Lean controls.
    assert.equal(claim.claim_state.recorded_refutation_attempts, version === 1 ? refutations : 0);
    assert.equal(claim.claim_state.certified_artifact, Boolean(compilation && version === 2));
    if (compilation)
      assert.equal(
        claim.claim_state.review_state,
        version === 1 ? "contested" : "independently-checked",
      );
    if (compilation && version === 2) assert.equal(claim.claim_state.unchallenged, true);
    const evidence = await call(
      `/p/${problem}/formal.json?through=${claim.cursor}&target=${entry.evidence_id}`,
    );
    const review = reviewId
      ? await call(`/p/${problem}/formal.json?through=${claim.cursor}&target=${reviewId}`)
      : undefined;
    result.push({ claim, evidence, review, statement, source });
    if (version === 1) {
      // Keep the original snapshot. Withdraw only the counterexample and
      // read the same claim and certificate at the new cut before revision.
      const report = JSON.parse(claim.items.find((item) => item.id === challengeId).body);
      await call(
        `${path}/evidence/${challengeId}/retract`,
        {
          source_event_id: report.event,
          source_digest: report.content_digest,
          reason: "Withdraw this test report to inspect the remaining evidence separately.",
        },
        reviewer,
        200,
      );
      const after = await call(claimUrl);
      const removed = JSON.parse(after.items.find((item) => item.id === challengeId).body);
      assert.equal(removed.scientific_status.withdrawal, "withdrawn");
      assert.equal(after.claim_state.stale, true);
      corrected = {
        claim: after,
        evidence: await call(
          `/p/${problem}/formal.json?through=${after.cursor}&target=${entry.evidence_id}`,
        ),
      };
    }
  }
  const publication = result[1].evidence.records[0].publication;
  const cursor = result[1].claim.cursor;
  const original = result[0].evidence.records[0].publication;
  const previous = await call(`/p/${problem}/claims/${claim_id}@1.json`);
  assert.equal(previous.claim_state.latest_version, 2);
  const oldEvidence = await call(
    `/p/${problem}/formal.json?through=${previous.cursor}&target=${original.object_id}`,
  );
  const history = await call(`/p/${problem}/formal.json?through=${cursor}&after=${original.seq}`);
  assert(history.records.every((record) => record.publication.seq > original.seq));
  assert.deepEqual(
    history.records.find((record) => record.publication.object_id === publication.object_id),
    result[1].evidence.records[0],
  );
  const small = await call(`${path}/pack?profile=formal&max_tokens=800`, undefined, reviewer);
  assert(small.tokens_estimate <= 800 && small.omitted.length > 0);
  assert(!JSON.stringify(small).includes("Private scratch"));
  for (const [format, media] of [
    ["md", "text/markdown"],
    ["html", "text/html"],
  ]) {
    const face = await worker.fetch(`${origin}/p/${problem}/formal.${format}?through=${cursor}`, {
      headers: { "user-agent": userAgent },
    });
    assert.equal(face.status, 200);
    assert(face.headers.get("content-type").startsWith(media));
    const text = await face.text();
    assert(!text.includes("Private scratch"));
    assert(text.includes("Missing hypothesis. The Fellow reported a difficulty"));
    assert(text.includes("Possible counterexample. The Fellow proposed a test."));
    const hrefs = Array.from(
      text.matchAll(format === "md" ? /\]\((\/p\/[^)]+)\)/g : /href="(\/p\/[^"]+)"/g),
      ([, path]) => path.replaceAll("&amp;", "&"),
    );
    for (const snapshot of result) {
      assert(text.includes(snapshot.evidence.target));
      const state = snapshot.claim.claim_state;
      const claimPath = `/p/${problem}/claims/${state.claim_id}@${state.version}.json?through=${cursor}`;
      assert(hrefs.includes(claimPath));
      const claim = await call(claimPath);
      assert.equal(claim.cursor, cursor);
      assert.equal(claim.claim_state.version, state.version);
      for (const page of [snapshot.evidence, snapshot.review].filter(Boolean)) {
        const recordPath = `/p/${problem}/formal.json?through=${cursor}&target=${page.target}`;
        assert(hrefs.includes(recordPath));
        const record = await call(recordPath);
        assert.equal(record.cursor, cursor);
        assert.deepEqual(record.records, page.records);
      }
      if (snapshot.review) {
        assert(text.includes(snapshot.review.target));
        assert(text.includes("The reviewer reported that compilation succeeded."));
        assert(
          text.includes(
            state.version === 1
              ? "the theorem did not match the claim."
              : "the theorem matched the claim.",
          ),
        );
        assert(
          text.includes(
            snapshot.review.records[0].content.verification.statement_comparison.result,
          ),
        );
      }
    }
  }
  console.log("Checked bounded formal pack, history, exact reads, Markdown and HTML", cursor);
  // Change only the transitive premise. The main claim keeps citing the
  // original publication and the same certificate still replays.
  await post("revise", {
    claim_id: order.claim_id, base_version: 1, kind,
    statement: "For natural numbers x and y, the negation of y ≤ x is equivalent to x < y.",
    falsifier: "A natural-number pair for which exactly one of the two conditions holds.",
    depends_on: [],
  });
  const revisedPremise = await call(`/p/${problem}/claims/${claim_id}@2.json`);
  assert.equal(revisedPremise.cursor, cursor + 1);
  assert.equal(revisedPremise.claim_state.latest_version, 2);
  await call(
    `/v1/sessions/${session.session_id}/evidence/${publication.object_id}/retract`,
    {
      source_event_id: publication.event_id,
      source_digest: `sha256:${publication.payload_sha256}`,
      reason: "Withdrawing this calibration certificate to check reader handling of corrections.",
    },
    token,
    200,
  );
  const claim = await call(`/p/${problem}/claims/${claim_id}@2.json`);
  const withdrawn = claim.items.find((item) => item.id === publication.object_id);
  assert.equal(JSON.parse(withdrawn.body).scientific_status.withdrawal, "withdrawn");
  const evidence = await call(
    `/p/${problem}/formal.json?through=${claim.cursor}&target=${publication.object_id}`,
  );
  let reviewWithdrawal;
  if (compilation) {
    const report = result[1].review.records[0].publication;
    await call(
      `${path}/reviews/${report.object_id}/retract`,
      {
        source_event_id: report.event_id,
        source_digest: `sha256:${report.payload_sha256}`,
        reason: "Withdraw my comparison after the certificate was withdrawn.",
      },
      reviewer,
      200,
    );
    reviewWithdrawal = await call(`/p/${problem}/claims/${claim_id}@2.json`);
    const row = reviewWithdrawal.items.find((item) => item.id === report.object_id);
    assert.equal(JSON.parse(row.body).scientific_status.withdrawal, "withdrawn");
  }
  const gap = result[1].claim.items.find((item) => item.kind === "claim-proof-gap");
  await call(`${path}/gaps/close`, { gap_id: gap.id, outcome: "withdrawn" }, reviewer, 201);
  await reviseStatement(problem, sponsor, token, {
    action: "revise-statement",
    statement: "For natural numbers x and y with y positive, is x % y always less than y?",
    motivation: "State the positive divisor condition explicitly after the counterexample at zero.",
    falsifier: "A pair of natural numbers with y positive and x % y at least y.",
  });
  const currentClaim = `/p/${problem}/claims/${claim_id}@2.json`;
  const drifted = await call(currentClaim);
  const moved = await call(
    `/v1/sessions/${session.session_id}/reanchor`,
    { claim_id, base_version: 2, client_context_cursor: drifted.cursor },
    token,
    200,
  );
  assert.equal(moved.statement_version, 2);
  // A second filing points to a different step. The reviewer can cite
  // a saved premise as a proposed resolution without changing the capsule.
  const branch = result[1].claim.items.find((item) =>
    item.kind === "claim-dependency" && JSON.parse(item.body).dependency_depth === 1);
  const step = await call(`${path}/gaps`, {
    target_claim_id: claim_id,
    target_version: 2,
    obligation: "Which argument establishes the bound when the algorithm returns x directly?",
    closes_what: "The small dividend case of the corrected bound.",
  }, reviewer, 201);
  await call(`${path}/gaps/close`, {
    gap_id: step.gap_id, outcome: "closed-by", closed_by: branch.id,
  }, reviewer, 201);
  const reanchored = await call(currentClaim);
  return {
    result,
    revisedPremise,
    drifted,
    reanchored,
    corrected,
    beforeChallenge,
    reviewWithdrawal,
    withdrawn: { claim, evidence },
    superseded: { claim: previous, evidence: oldEvidence },
  };
}

function parseCliArgs(argv) {
  const positional = [];
  let nativeSha256 = process.env.ASIMPOSIUM_FRANKENLEAN_NATIVE_SHA256;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--native-sha256") {
      assert(i + 1 < argv.length, "--native-sha256 requires a 64-hex SHA-256 digest");
      nativeSha256 = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      assert.fail(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }
  return { positional, nativeSha256 };
}

function verifyPinnedNativeBinary(nativePath, expectedHex) {
  assert(
    typeof expectedHex === "string" && /^[0-9a-fA-F]{64}$/.test(expectedHex),
    "Missing or invalid pinned digest for native-reader: supply --native-sha256 <64-hex> or ASIMPOSIUM_FRANKENLEAN_NATIVE_SHA256 (printed by WITH_NATIVE=1 bash scripts/frankenlean/build.sh)",
  );
  const entry = lstatSync(nativePath, { throwIfNoEntry: false });
  assert(
    entry && !entry.isSymbolicLink() && entry.isFile() && entry.size > 0,
    "Expected native-reader to be an existing, nonempty regular file (symlinks are refused)",
  );
  const actual = createHash("sha256").update(readFileSync(nativePath)).digest();
  const expected = Buffer.from(expectedHex.toLowerCase(), "hex");
  assert(
    timingSafeEqual(actual, expected),
    `Native reader SHA-256 mismatch: expected ${expectedHex.toLowerCase()}, got ${actual.toString("hex")}`,
  );
}

const { positional: cliPositional, nativeSha256: expectedNativeSha256 } = parseCliArgs(
  process.argv.slice(2),
);
const [html, wasm, capsule, native, lean] = cliPositional;
assert(
  html && wasm && capsule && native,
  "Expected [--native-sha256 <64-hex>] reader.html reader.wasm init-core.flnpack.gz native-reader [trusted-Lean-4.36.0]",
);
// The first argument is an input. Fail before invoking Lean or populating a local ledger.
const readerFile = statSync(html, { throwIfNoEntry: false });
assert(
  readerFile?.isFile() && readerFile.size > 0,
  "Expected an existing, nonempty reader HTML file. Build it first with bun scripts/frankenlean/main.ts pack --wasm reader.wasm --out reader.html",
);
// Verify the caller-supplied native binary digest before running any external process (G-16).
verifyPinnedNativeBinary(native, expectedNativeSha256);
const prelude = vendored("src/Init/Prelude.lean").toString();
const compilation = lean ? comparePrelude(lean, prelude) : undefined;
const refutations = compilation ? 3 : 2;
const raw = gunzipSync(readFileSync(capsule), { maxOutputLength: 67108864 });
assert.equal(
  createHash("sha256").update(raw).digest("hex"),
  "f425a3369f6e0b4a948aac283a317ff081aa52343224b7dea35b4eabb5a90cad",
);
const cli = JSON.parse(
  execFileSync(
    "bun",
    [
      "scripts/frankenlean/main.ts",
      "check",
      "--wasm",
      wasm,
      "--capsule",
      capsule,
      "--declaration",
      "Nat.mod_lt",
    ],
    { timeout: 100000 },
  ),
);
const observed = JSON.parse(
  execFileSync(native, [], {
    input: Buffer.concat([Buffer.from([10]), Buffer.from("Nat.mod_lt"), raw]),
    timeout: 90000,
  }),
);
assert.deepEqual(cli.observation, observed);
console.log("Native and WASM reader agree", cli.worker_sha256);
const { result: records, corrected, withdrawn, superseded, reviewWithdrawal, beforeChallenge, revisedPremise, drifted, reanchored } =
  await runLocalWorkerJourney(snapshots);
const artifacts = join(import.meta.dirname, "artifacts");
mkdirSync(artifacts, { recursive: true });
const directory = mkdtempSync(join(artifacts, "frankenlean-"));
console.log("Local test snapshots", directory);
function save(name, data) {
  const path = join(directory, name);
  writeFileSync(path, data, { flag: "wx", mode: 0o600 });
  return path;
}
const tool = "scripts/frankenlean/main.ts";
const lock = save("flake.lock", vendored("flake.lock"));
const reference = save("reference.json", JSON.stringify(cli));
function assemble(key, claim, evidence) {
  return [
    tool,
    "study",
    "--claim",
    save(`claim-${key}.json`, JSON.stringify(claim)),
    "--evidence",
    save(`evidence-${key}.json`, JSON.stringify(evidence)),
    "--lock",
    lock,
    "--reference",
    reference,
  ];
}
function refuse(args, reason) {
  const rejected = spawnSync("bun", args, { encoding: "utf8", timeout: 15000 });
  assert.equal(rejected.status, 5, rejected.stderr);
  assert.equal(rejected.stdout, "");
  assert.match(rejected.stderr, reason);
}
const refused = join(directory, "refused.json");
refuse(
  [...assemble("corrected", corrected.claim, corrected.evidence), "--out", refused],
  /stale inputs/,
);
assert(!existsSync(refused));
refuse(
  [...assemble("superseded", superseded.claim, superseded.evidence), "--out", refused],
  /Current claim text unavailable/,
);
assert(!existsSync(refused));
refuse(
  [...assemble("withdrawn", withdrawn.claim, withdrawn.evidence), "--out", refused],
  /withdrawn|inconsistent exact formal record|Current claim text unavailable/,
);
assert(!existsSync(refused));
console.log("Refused withdrawn certificate at cursor", withdrawn.claim.cursor);
const early = join(directory, "before-challenge.json");
const { study_sha256: earlyHash } = JSON.parse(
  execFileSync("bun", [
    ...assemble("early", beforeChallenge.claim, beforeChallenge.evidence),
    "--out", early,
  ]),
);
assert.equal(earlyHash, sha(readFileSync(early)));
const laterClaims = ["superseded", "withdrawn"].map((key) => join(directory, `claim-${key}.json`));
const changedQuestion = save("claim-drifted.json", JSON.stringify(drifted));
const updatedInput = save("claim-premise-revised.json", JSON.stringify(revisedPremise));
const movedClaim = save("claim-reanchored.json", JSON.stringify(reanchored));
const correction = join(directory, "claim-corrected.json");
refuse([tool, "check", "--wasm", wasm, "--declaration", cli.requested, "--capsule", capsule,
  "--later-claim", correction], /--later-claim/);
const pages = records.map(({ claim, evidence, review, statement, source }, index) => {
  const file = join(directory, `study-${index + 1}.json`);
  const local = join(directory, `reader-${index + 1}.html`);
  const result = JSON.parse(
    execFileSync("bun", [
      ...assemble(index + 1, claim, evidence),
      ...(review ? ["--review", save(`review-${index + 1}.json`, JSON.stringify(review))] : []),
      "--out",
      file,
    ]),
  );
  const bytes = readFileSync(file, "utf8");
  assert.equal(result.study_sha256, sha(bytes));
  assert.equal(result.independent_review_required, true);
  assert.equal(JSON.parse(bytes).source_sha256, sha(source));
  assert(!bytes.includes("Private scratch"));
  const pins = ["--wasm", wasm, "--study", file, "--study-sha256", sha(bytes).toUpperCase()];
  if (index === 0) {
    const check = [tool, "check", "--capsule", capsule, ...pins];
    refuse([...check, "--lock", reference], /Lock digest mismatch/);
    refuse([...check, "--lock", lock, "--lock", reference], /--declaration/);
    refuse([...check, "--lock", ""], /--declaration/);
    refuse([...check, "--lock", lock, "--later-claim", laterClaims[1]], /later claim/);
    refuse([...check, "--lock", lock, "--later-claim", correction, "--later-claim", correction], /--later-claim/);
    const bound = JSON.parse(execFileSync("bun", [...check, "--lock", lock,
      "--later-claim", correction], { timeout: 100000 }));
    assert.deepEqual(bound.report, cli);
    assert.equal(bound.snapshot.later.cursor, corrected.claim.cursor);
    assert.equal(bound.snapshot.later.stale, true);
    assert.equal(bound.snapshot.later.latest_version, 1);
    assert.equal(bound.snapshot.later.sha256, sha(readFileSync(correction)));
    assert.equal(bound.snapshot.later.withdrawals.length, 1);
    assert.equal(bound.snapshot.later.withdrawals[0].role, "counterevidence");
    assert.equal(bound.snapshot.later.withdrawals[0].seq, corrected.claim.cursor);
    assert.equal(bound.snapshot.study_sha256, sha(bytes));
    assert.equal(bound.snapshot.statement, statement);
    assert.equal(bound.snapshot.refutation_attempts, refutations);
    assert.deepEqual(bound.snapshot.evidence_chain, {
      own_ceiling: "computation", complete: false, ceiling: null,
      weakest_path: [bound.snapshot.claim], reason: "premise-contested",
    });
    assert.deepEqual(bound.snapshot.problem_statement, { anchored: 1, current: 1, drifted: false });
    assert.equal(bound.snapshot.proof_obligations.coverage, "complete");
    assert.equal(bound.snapshot.proof_obligations.records.length, 1);
    assert.match(bound.snapshot.proof_obligations.records[0].obligation, /when y = 0/);
    assert.deepEqual(bound.snapshot.other_reviews, []);
    assert.equal(bound.snapshot.unavailable_reviews, 0);
    assert.equal(bound.snapshot.unavailable_evidence, 0);
    const [missing, suggestion, report] = bound.snapshot.challenges;
    assert.deepEqual(bound.snapshot.challenges.map((item) => item.direction), ["informs", "informs", "refutes"]);
    assert.equal(missing.obstruction.blocker, "missing-hypothesis");
    assert.equal(missing.witness, null);
    assert.match(missing.obstruction.witness_seed, /boundary/);
    assert.equal(suggestion.witness, "Test the permitted pair x = y = 0.");
    assert.match(suggestion.obstruction.analysis, /written domain/);
    assert.equal(report.witness, null);
    assert.equal(report.check.result, "fired");
    assert.equal(report.check.evidence[0].evidence_id, evidence.target);
    const [tested] = bound.snapshot.cited_evidence;
    assert.equal(bound.snapshot.cited_evidence.length, 1);
    assert.match(tested.text, /5 % 2 = 1/);
    assert.match(tested.notice, /dual-use-boundary/);
    assert.equal(bound.snapshot.certificate.check.result, "survived");
    assert.equal(bound.snapshot.certificate.check.evidence[0].evidence_id, tested.publication.object_id);
    if (compilation) assert.deepEqual(bound.snapshot.review.method.evidence.map((ref) => ref.evidence_id),
      [tested.publication.object_id, report.publication.object_id]);
    assert.match(report.text, /In Lean Nat, 0 % 0 = 0/);
  }
  if (index === 1) {
    const { snapshot, report } = JSON.parse(execFileSync("bun", [
      tool, "check", "--capsule", capsule, ...pins, "--lock", lock,
    ], { timeout: 100000 }));
    assert.deepEqual(report, cli);
    assert.equal(snapshot.later, undefined);
    assert.equal(snapshot.premises.complete, true);
    assert.equal(snapshot.premises.records.length, 2);
    const [direct, inherited] = snapshot.premises.records;
    assert.deepEqual(snapshot.evidence_chain, {
      own_ceiling: compilation ? "certified" : "computation", complete: true,
      ceiling: "assertion", weakest_path: [snapshot.claim, direct.target], reason: "weakest-evidence",
    });
    assert.deepEqual(inherited.path, [snapshot.claim, direct.target, inherited.target]);
    assert.match(inherited.notice, /dual-use-boundary/);
    assert.equal(inherited.assessment.disposition, "open");
    assert.equal(snapshot.proof_obligations.coverage, "complete");
    assert.deepEqual(snapshot.proof_obligations.records[0].path, inherited.path);
    assert(snapshot.proof_obligations.records[0].filing.seq < snapshot.claim_seq);
    const updated = JSON.parse(execFileSync("bun", [
      tool, "check", "--capsule", capsule, ...pins, "--lock", lock, "--later-claim", updatedInput,
    ], { timeout: 100000 }));
    assert.deepEqual(updated.report, cli);
    const { later, ...unchanged } = updated.snapshot;
    assert.deepEqual(unchanged, snapshot);
    assert.equal(later.evidence_chain?.reason, "premise-not-current");
    assert.deepEqual(later.evidence_chain.weakest_path, inherited.path);
    assert.equal(later.premises.changes.length, 1);
    assert.equal(later.premises.changes[0].target, inherited.target);
    assert.equal(later.premises.changes[0].after.latestVersion, 2);
  }
  const packed = JSON.parse(
    execFileSync("bun", [tool, "pack", ...pins, "--lock", lock,
      "--later-claim", laterClaims[index], "--out", local]),
  );
  assert.equal(packed.html_sha256, sha(readFileSync(local)));
  return { url: pathToFileURL(local).href, statement, source, file, anchor: sha(bytes) };
});

// A claim JSON already includes full reported checks within its budget.
// Withholding the optional review file must not make a mismatch disappear.
let pageOnly;
if (compilation) {
  const { review, ...study } = JSON.parse(readFileSync(pages[0].file, "utf8"));
  const bytes = Buffer.from(JSON.stringify(study));
  const file = save("claim-reviews.json", bytes);
  const pins = ["--wasm", wasm, "--study", file, "--study-sha256", sha(bytes), "--lock", lock];
  const { snapshot } = JSON.parse(execFileSync("bun", [
    tool, "check", "--capsule", capsule, ...pins,
  ], { timeout: 100000 }));
  assert.equal(snapshot.review, null);
  assert.equal(snapshot.other_reviews.length, 1);
  assert.equal(snapshot.other_reviews[0].id, review.target);
  assert.equal(snapshot.other_reviews[0].comparison, "mismatch");
  assert(!Object.hasOwn(snapshot.other_reviews[0], "compiler_output"));
  const fixed = join(directory, "claim-reviews.html");
  execFileSync("bun", [tool, "pack", ...pins, "--out", fixed]);
  pageOnly = { file, anchor: sha(bytes), url: pathToFileURL(fixed).href };
}

// Change a single statement within an otherwise well-formed data block.
const original = readFileSync(join(directory, "reader-1.html"), "utf8");
const altered = original.replace(/id="assets">([^<]+)/, (_, encoded) => {
  const data = JSON.parse(Buffer.from(encoded, "base64").toString());
  data.study.context.statement = "Substituted statement";
  return `id="assets">${Buffer.from(JSON.stringify(data)).toString("base64")}`;
});
assert.notEqual(original, altered);
const damaged = pathToFileURL(save("damaged-reader.html", altered)).href;

// A single file for readers who want to try the calibration without
// tracking four files and two digests. Only use these local fixture studies.
const demoFile = join(directory, "One-theorem-two-claims.html");
function demoArgs(first, second, sample = capsule) {
  return [
    tool, "demo", "--wasm", wasm, "--capsule", sample, "--lock", lock,
    "--study", first.file, "--study-sha256", first.anchor,
    "--revision", second.file, "--revision-sha256", second.anchor,
  ];
}
refuse([...demoArgs(pages[1], pages[0]), "--out", refused], /ordered remainder studies/);
refuse([...demoArgs(pages[0], { ...pages[1], anchor: pages[0].anchor }), "--out", refused], /digest or size/);
refuse([...demoArgs(pages[0], pages[1], lock), "--out", refused], /pinned Init sample/);
refuse([...demoArgs(pages[0], pages[1]), "--revision", pages[1].file, "--out", refused], /--revision/);
// A pair of matching reports still cannot stand in for a real observation.
const substituted = pages.map(({ file }, i) => {
  const study = JSON.parse(readFileSync(file, "utf8"));
  study.reference.observation.target.kernel_type = "synthetic incorrect type";
  const bytes = JSON.stringify(study);
  return { file: save(`incorrect-type-${i}.json`, bytes), anchor: sha(bytes) };
});
refuse([...demoArgs(...substituted), "--out", refused], /differs from the reference/);
assert(!existsSync(refused));
refuse([...demoArgs(pages[0], pages[1]), "--later-claim", laterClaims[0], "--out", refused], /--later-revision/);
const demoReceipt = JSON.parse(execFileSync(
  "bun", [...demoArgs(pages[0], pages[1]), "--later-claim", laterClaims[0],
    "--later-revision", movedClaim, "--out", demoFile], { timeout: 100000 },
));
const demoBytes = readFileSync(demoFile);
assert.equal(demoReceipt.html_sha256, sha(demoBytes));
assert.equal(demoReceipt.reader_sha256, cli.reader_sha256);
assert.equal(demoReceipt.worker_sha256, cli.worker_sha256);
const demoUrl = pathToFileURL(demoFile).href;

const browser = await chromium.launch({
  executablePath: process.env.ASIMPOSIUM_CHROMIUM_EXECUTABLE,
  headless: true,
});
try {
  const context = await browser.newContext({
    offline: true,
    userAgent: "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
  });
  const page = await context.newPage();
  const requests = [],
    errors = [];
  context.on("request", (r) => {
    if (!r.url().startsWith("blob:")) requests.push([r.method(), r.url()]);
  });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text().slice(0, 180));
  });
  const url = pathToFileURL(html).href;
  await page.goto(url);
  const input = page.locator("#file"),
    field = page.locator("#name"),
    run = page.locator("#run"),
    cancel = page.locator("#cancel");
  const output = page.locator("#json");
  await page.waitForFunction(() => !document.getElementById("file").disabled);
  assert(await run.isDisabled());
  await input.setInputFiles(capsule);
  await field.fill("Nat..mod_lt");
  assert(await run.isDisabled());
  await field.fill("Nat.mod_lt");
  async function start() {
    assert.equal(await output.textContent(), "");
    await run.press("Enter");
  }
  async function done() {
    await cancel.waitFor({ state: "hidden", timeout: 95000 });
    const text = await output.textContent();
    assert(text, JSON.stringify([await page.locator("#status").textContent(), errors]));
    const report = JSON.parse(text);
    console.log(
      report.requested,
      report.observation.verdict.status,
      report.observation.target?.kind ?? "no target",
    );
    return report;
  }
  await start();
  await cancel.press("Enter");
  assert.equal(await output.textContent(), "");
  assert.equal(await page.evaluate(() => document.activeElement.id), "run");
  await start();
  await field.fill("ASImposium.Missing");
  assert(await cancel.isHidden());
  await start();
  assert.equal((await done()).observation.target, null);
  await field.fill("propext");
  await start();
  assert.equal((await done()).observation.target.kind, "axiom");
  assert(await page.locator("#author").isHidden());
  await field.fill("Nat.add_zero");
  await start();
  assert.equal((await done()).observation.target.kind, "theorem");
  await field.fill("Nat.mod_lt");
  await start();
  assert.deepEqual(await done(), cli);
  assert(await page.locator("#example").isVisible());
  assert.equal(await page.locator("#prepare").count(), 1, "prepare a study without the CLI");
  assert.match(await page.locator("#type").textContent(), /Implicit v1 : @Nat/);
  assert.match(
    await page.locator("#type").textContent(),
    /Default v2 : .*@LT\.lt.*@OfNat\.ofNat.* 0.* v1/,
  );
  assert.deepEqual(cli.observation.target.dependencies.incomplete, []);
  assert.equal(cli.observation.target.dependencies.nodes, 211);
  assert.equal(cli.observation.target.dependencies.edges, 1271);
  const mutated = Buffer.from(raw);
  mutated[10000] ^= 1;
  // This exact sample's canonical archive carries the manifest epoch at byte
  // 83. Keep the chunks intact so this reaches the Judge's epoch check.
  const wrongEpoch = Buffer.from(raw);
  assert.equal(wrongEpoch.readUInt32LE(83), 4036000);
  wrongEpoch.writeUInt32LE(4033000, 83);
  for (const buffer of [mutated, raw.subarray(0, 512), wrongEpoch]) {
    await input.setInputFiles({
      name: "init-core.flnpack",
      mimeType: "application/octet-stream",
      buffer,
    });
    assert(await page.locator("#example").isHidden());
    await start();
    const result = (await done()).observation;
    assert.equal(result.verdict.status, "malformed");
    if (buffer === wrongEpoch) assert.equal(result.verdict.error_kind, "axiom-mismatch");
    assert(!("target" in result));
  }
  const tooBig = gzipSync(Buffer.alloc(67108865), { level: 1 });
  await input.setInputFiles({ name: "oversize.gz", mimeType: "application/gzip", buffer: tooBig });
  await start();
  await cancel.waitFor({ state: "hidden", timeout: 95000 });
  assert.match(await page.locator("#status").textContent(), /unavailable/);
  assert.equal(await output.textContent(), "");
  await input.setInputFiles(capsule);
  await start();
  assert.deepEqual(await done(), cli);
  await page.setViewportSize({ width: 360, height: 680 });
  // Build data from the files a reader can actually save, without giving
  // the page a reference JSON, a study or an expected digest.
  const author = page.locator("#author");
  const select = (id, file) => page.locator(`#${id}`).setInputFiles(file);
  const prepare = page.locator("#prepare");
  const download = page.locator("#download");
  const draft = page.locator("#candidate");
  const checkReview = (text, index) => {
    if (!compilation) return assert.match(text, /Reviewer comparison unavailable/);
    assert.match(text, /The reviewer reported that compilation succeeded\./);
    assert.match(text, index === 0
      ? /“refute”.*the theorem did not match the claim\./
      : /“confirm”.*the theorem matched the claim\./);
  };
  const checkLater = async (index, moved = false) => {
    const update = await page.locator("#update").innerText();
    const history = await page.locator("#history").innerText();
    const details = JSON.parse(await page.locator("#context").textContent());
    assert.equal(details.later.sha256, sha(readFileSync(moved ? movedClaim : laterClaims[index])));
    assert.equal(details.later.cursor, moved ? reanchored.cursor : (index ? withdrawn : superseded).claim.cursor);
    assert.equal(details.later.withdrawals.length, moved && compilation ? 2 : 1);
    if (moved) {
      assert.match(update, /problem changed from S@1 to S@2/);
      assert.match(update, /moved this claim from S@1 to S@2/);
      assert.match(update, /Proof gap G-\d+ on C-\d+@1 was withdrawn at entry/);
      if (compilation) assert.match(update, /review was withdrawn/);
    }
    assert.equal(details.later.unavailable.length, 0);
    const [event] = details.later.withdrawals;
    assert(history.includes(event.event) && history.includes(event.id));
    assert(history.includes(update));
    assert(update.includes(`cursor ${details.later.cursor}`));
    assert(update.includes(`Entry ${index ? withdrawn.claim.cursor : corrected.claim.cursor}`));
    if (index) {
      assert.match(update, /certificate was withdrawn/);
      assert.match(update, /argument still cites C-\d+@1\. The later page lists C-\d+@2/);
      assert.equal(event.id, details.evidence);
      assert.doesNotMatch(update, /counterevidence|newer version/);
    } else {
      assert.match(update, /newer version.*@2.*counterevidence was withdrawn.*unresolved/);
      assert.doesNotMatch(update, /certificate was withdrawn/);
    }
  };
  const checkLimit = (text, index) => {
    if (index === 0) assert.match(text, /ceiling is unknown.*dispute about C-\d+@1/);
    else {
      assert.match(text, compilation ? /alone as “certified”/ : /alone as “computation”/);
      assert.match(text, /Premise C-\d+@1 limits the whole argument to “assertion”/);
    }
  };
  const checkChallenges = async (id, index) => {
    const proof = page.locator(id === "challenges" ? "#proof-context" : "#draft-proof");
    checkLimit(await proof.innerText(), index);
    assert.match(await proof.innerText(), /Problem statement S@1 at cursor/);
    assert.match(await proof.innerText(), /One recorded proof step remains open/);
    await proof.getByText(/Missing proof step/).press("Enter");
    assert.match(await proof.innerText(), /usr_remainder_review/);
    if (index === 0) {
      assert.match(await proof.innerText(), /Justify the strict bound when y = 0/);
      assert.doesNotMatch(await proof.textContent(), /Earlier premise|order lemma/);
    } else {
      assert.doesNotMatch(await proof.textContent(), /when y = 0|history is incomplete/);
      assert.match(await proof.innerText(), /Identify the order lemma/);
      const limit = proof.getByRole("button", { name: /^Read limiting premise/ });
      const direct = proof.getByText(/^Direct premise ·/);
      const target = (await limit.innerText()).split(" ").at(-1);
      assert((await direct.innerText()).includes(target));
      assert((await proof.innerText()).includes(`@2 → ${target}`));
      await limit.press("Enter");
      assert(await direct.evaluate((el) => el === document.activeElement));
      assert.match(await proof.innerText(), /returning the natural number x/);
      await proof.getByRole("button", { name: /^Read premise/ }).press("Enter");
      const heading = proof.getByText(/^Earlier premise ·/);
      assert(await heading.evaluate((el) => el === document.activeElement));
      assert.match(await heading.innerText(), /open · unreviewed/);
      const visible = await proof.innerText();
      assert.match(visible, /usr_remainder_test/);
      assert(visible.indexOf("dual-use-boundary") >= 0 &&
        visible.indexOf("dual-use-boundary") < visible.indexOf("if y ≤ x is false then x < y"));
    }
    const panel = page.locator(`#${id}`);
    const text = await panel.textContent();
    assert.match(text, /A natural-number pair in the stated domain/);
    assert.doesNotMatch(text, /unavailable for inspection/);
    if (index === 0) {
      assert.match(text, /Missing hypothesis · exploratory/);
      assert.equal(await panel.locator("summary").filter({ hasText: /^Suggested test ·/ }).count(), 1);
      await panel.getByText(/Missing hypothesis ·/).press("Enter");
      assert.match(await panel.innerText(), /before applying Nat.mod_lt/);
      assert.match(await panel.innerText(), /A natural divisor can be zero/);
      assert.match(await panel.innerText(), /Author’s example/);
      await panel.getByText(/Suggested test ·/).press("Enter");
      assert.match(await panel.innerText(), /The written domain permits zero/);
      assert.match(text, /Suggested test · exploratory/);
      assert.match(text, /Test the permitted pair x = y = 0/);
      assert.match(text, /Reported counterevidence · confirmatory/);
      assert.match(text, /In Lean Nat, 0 % 0 = 0/);
      assert.match(text, /usr_remainder_review/);
      await panel.getByText(/Reported counterevidence/).click();
      assert(await panel.getByText(/In Lean Nat, 0 % 0 = 0/).isVisible());
      const report = panel.locator("details").filter({ has: page.locator("summary", { hasText: /^Reported counterevidence/ }) });
      await report.getByText("Reported falsification test and cited evidence").press("Enter");
      assert.match(await panel.innerText(), /What would have counted as failure/);
      assert.match(await panel.innerText(), /fired/);
      assert((await panel.innerText()).includes(records[0].evidence.target));
      const follow = async (from, heading) => {
        await from.press("Enter");
        assert(await heading.evaluate((node) => node.parentElement.open && document.activeElement === node));
      };
      const certificate = panel.getByText(/^Submitted certificate ·/);
      const toCertificate = report.getByRole("button", { name: /^Read #\d+ · supports/ });
      assert.equal(await toCertificate.locator("span").innerText(), records[0].evidence.target);
      await follow(toCertificate, certificate);
      assert.match(await certificate.innerText(), /reported test survived/);
      const check = panel.getByText("Reported falsification test and cited evidence").first();
      await check.press("Enter");
      assert.match(await panel.innerText(), /with x = 5 and y = 2/);
      const calculation = panel.getByText(/^Cited computation ·/);
      assert.equal(await calculation.count(), 1);
      await follow(panel.getByRole("button", { name: /^Read #\d+ · supports/ }).first(), calculation);
      const visible = await panel.innerText();
      assert.match(visible, /5 % 2 = 1/);
      assert(visible.indexOf("dual-use-boundary") >= 0 && visible.indexOf("dual-use-boundary") < visible.indexOf("5 % 2 = 1"));
      if (compilation) {
        const reviews = page.locator(id === "challenges" ? "#review-method" : "#draft-reports");
        await reviews.getByText(/^Review method ·/).press("Enter");
        assert.match(await reviews.innerText(), /positive-divisor example/);
        assert.equal(await reviews.getByRole("button").count(), 2);
        await follow(reviews.getByRole("button", { name: /· supports/ }), calculation);
        await follow(reviews.getByRole("button", { name: /· refutes/ }), report.locator("summary").first());
      }
    } else {
      assert.doesNotMatch(text, /Suggested test|Missing hypothesis|Reported counterevidence|0 % 0 = 0|5 % 2|Cited computation/);
      assert.equal(await panel.locator(".citation").count(), 0);
    }
  };
  const noDraft = async () => {
    assert(await draft.isHidden());
    assert.equal(await download.getAttribute("href"), null);
    assert.equal(await download.getAttribute("download"), null);
    for (const id of ["draft-pin", "draft-claim", "draft-proof", "draft-challenges", "draft-review", "draft-reports", "draft-hash", "draft-notices"])
      assert.equal(await page.locator(`#${id}`).textContent(), "", id);
  };
  const build = async () => {
    assert(await prepare.isEnabled());
    await prepare.press("Enter");
    await cancel.waitFor({ state: "hidden", timeout: 95000 });
  };
  await author.locator("summary").click();
  assert(await prepare.isDisabled());
  await select("claim-record", join(directory, "claim-1.json"));
  await select("evidence-record", join(directory, "evidence-2.json"));
  await select("build-lock", lock);
  await build();
  await noDraft();
  assert.match(await page.locator("#draft-status").innerText(), /Could not prepare/);
  await select("claim-record", join(directory, "claim-corrected.json"));
  await select("evidence-record", join(directory, "evidence-corrected.json"));
  await build();
  await noDraft();
  assert.match(await page.locator("#draft-status").innerText(), /stale inputs/);
  assert.deepEqual(JSON.parse(await output.textContent()), cli);
  await select("evidence-record", join(directory, "evidence-1.json"));
  const repeatStale = (file) => {
    const original = readFileSync(file, "utf8");
    const changed = original.replace('"stale":false', '"stale":true,"stale":false');
    assert.notEqual(original, changed);
    return Buffer.from(changed);
  };
  await select("claim-record", {
    name: "duplicate.json", mimeType: "application/json",
    buffer: repeatStale(join(directory, "claim-1.json")),
  });
  await build();
  await noDraft();
  assert.match(await page.locator("#draft-status").innerText(), /Ambiguous JSON/);
  await select("claim-record", join(directory, "claim-1.json"));
  // Cancel in the same turn, before a worker result can win the race.
  await page.evaluate(() => {
    document.getElementById("prepare").click();
    document.getElementById("cancel").click();
  });
  await noDraft();
  assert.match(await page.locator("#draft-status").innerText(), /canceled/);
  assert.deepEqual(JSON.parse(await output.textContent()), cli);
  for (const [index, record] of pages.entries()) {
    const version = index + 1;
    await select("claim-record", join(directory, `claim-${version}.json`));
    await noDraft();
    await select("evidence-record", join(directory, `evidence-${version}.json`));
    if (compilation) await select("review-record", join(directory, `review-${version}.json`));
    await build();
    assert(await draft.isVisible(), await page.locator("#draft-status").innerText());
    assert.match(await page.locator("#association").innerText(), /Independent review pending/);
    assert.match(await page.locator("#draft-pin").innerText(), index === 0 ? /@1 · disputed/ : /@2 · open/);
    assert.equal(await page.locator("#draft-claim").innerText(), record.statement);
    await checkChallenges("draft-challenges", index);
    assert.equal(await page.locator("#draft-hash").innerText(), record.anchor);
    assert.equal((await page.locator("#draft-notices").innerText()) !== "", index === 0);
    checkReview(await page.locator("#draft-review").innerText(), index);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
    assert.equal(await page.locator("#study-hash").inputValue(), "");
    assert(await page.locator("#study").isHidden());
    const pending = page.waitForEvent("download");
    await download.press("Enter");
    const received = await pending;
    const state = records[index].claim.claim_state;
    assert.equal(received.suggestedFilename(),
      `study-${state.claim_id}-v${state.version}-${record.anchor.slice(0, 12)}.json`);
    const stream = await received.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    assert.deepEqual(bytes, readFileSync(record.file));
    // The independent digest above came from the CLI. Use the downloaded
    // bytes, not the CLI file, in the offline replay and substitution tests.
    record.file = save(`browser-${version}.json`, bytes);
  }
  if (compilation) {
    await page.locator("#drop-review").click();
    await noDraft();
    await build();
    assert.match(await page.locator("#draft-review").innerText(), /the theorem matched the claim/);
    assert.match(await page.locator("#draft-reports").textContent(), /Both bind x and y/);
    assert.doesNotMatch(await page.locator("#draft-reports").textContent(), /allows a zero divisor/);
    assert.notEqual(await page.locator("#draft-hash").innerText(), pages[1].anchor);
    assert.equal(await page.locator("#review-record").inputValue(), "");
  }
  await page.locator("#reset-records").click();
  await noDraft();
  assert(await prepare.isDisabled());
  assert.equal(await page.locator("#review-record").inputValue(), "");
  await select("claim-record", join(directory, "claim-2.json"));
  await select("evidence-record", join(directory, "evidence-2.json"));
  await select("build-lock", lock);
  await build();
  assert(await draft.isVisible());
  console.log("Browser studies equal the CLI files byte for byte. Canceled and crossed inputs yielded no download.");
  // A reader can move between two independently pinned data files without
  // trusting a second executable. Keep the actual capsule selected throughout.
  assert.equal(await page.locator("#study-file").count(), 1);
  await page.locator("#load-study summary").click();
  const studyFile = page.locator("#study-file");
  const laterFile = page.locator("#later-file");
  const lockFile = page.locator("#lock-file");
  const anchor = page.locator("#study-hash");
  const load = page.locator("#load");
  const keep = page.locator("#keep");
  const revision = page.locator("#revision");
  const status = page.locator("#status");
  const cleared = async () => {
    assert(await page.locator("#study").isHidden());
    assert(await keep.isHidden());
    assert.equal(await revision.textContent(), "");
    assert.equal(await page.locator("#argument").textContent(), "");
    for (const id of ["history", "later-path", "update"])
      assert.equal(await page.locator(`#${id}`).textContent(), "", id);
    for (const id of ["pin", "statement", "proof-context", "challenges", "saved-reviews", "compared-statement", "comparison", "review-method", "source", "notices", "compiler", "context", "association", "json"])
      assert.equal(await page.locator(`#${id}`).textContent(), "", id);
    assert(await run.isDisabled());
  };
  const rejectStudy = async (reason) => {
    await load.press("Enter");
    await page.waitForFunction((text) => document.getElementById("status").textContent.includes(text), reason);
    await cleared();
  };
  await studyFile.setInputFiles(pages[0].file);
  await cleared();
  await noDraft();
  assert(await author.isHidden());
  assert(await load.isDisabled());
  await lockFile.setInputFiles(lock);
  // The same theorem checked before the independent counterexample still
  // replays. The later dispute must be visible both before and after replay.
  const disputed = join(directory, "claim-1.json");
  const newer = JSON.parse(execFileSync("bun", [
    tool, "check", "--capsule", capsule, "--wasm", wasm, "--lock", lock,
    "--study", early, "--study-sha256", earlyHash, "--later-claim", disputed,
  ], { timeout: 100000 }));
  assert.equal(newer.snapshot.disposition, "open");
  assert.equal(newer.snapshot.later.disposition, "disputed");
  assert.deepEqual(newer.snapshot.later.findings.map((f) => f.kind),
    compilation ? ["refutes", "review"] : ["refutes"]);
  assert.deepEqual(newer.snapshot.later.unavailable, []);
  const checkLaterRecords = async (later) => {
    const expected = structuredClone(later);
    const proof = expected.proof_obligations;
    const metadata = ({ obligation, closes_what, ...record }) => record;
    proof.changes = proof.changes.map(metadata);
    proof.earlier = proof.earlier.map(metadata);
    const text = await page.locator("#context").textContent();
    assert.doesNotMatch(text, /Justify the strict bound|Identify the order lemma/);
    assert.deepEqual(JSON.parse(text).later, expected);
  };
  const proofChanges = newer.snapshot.later.proof_obligations;
  assert.equal(proofChanges.coverage, "complete");
  assert.equal(proofChanges.changes.length, 1);
  assert.equal(proofChanges.changes[0].status, "open");
  assert.match(proofChanges.changes[0].obligation, /when y = 0/);
  await studyFile.setInputFiles(early);
  await anchor.fill(earlyHash);
  await laterFile.setInputFiles(disputed);
  await load.press("Enter");
  await page.locator("#study").waitFor();
  const history = await page.locator("#history").innerText();
  assert.match(history, /from open to disputed/);
  assert.match(history, /later report presents counterevidence/);
  assert.match(history, /Proof gap G-\d+ on C-\d+@1 was filed at entry/);
  await page.locator("#history").getByText(/^Missing proof step/).press("Enter");
  assert.match(await page.locator("#history").innerText(), /Justify the strict bound when y = 0/);
  for (const finding of newer.snapshot.later.findings) assert(history.includes(finding.id));
  assert.match(await page.locator("#pin").textContent(), /· open ·/);
  await start();
  assert.deepEqual(await done(), cli);
  const update = await page.locator("#update").innerText();
  assert.match(update, /from open to disputed/);
  assert.match(update, /later report presents counterevidence/);
  assert.match(update, /Proof gap G-\d+ on C-\d+@1 was filed at entry/);
  if (compilation) assert.match(update, /theorem does not match the claim/);
  await checkLaterRecords(newer.snapshot.later);
  console.log("A later dispute stays visible beside the unchanged earlier replay.");
  await page.locator("#drop-later").click();
  await cleared();
  await studyFile.setInputFiles(pages[1].file);
  await anchor.fill(pages[1].anchor);
  await laterFile.setInputFiles(updatedInput);
  await load.press("Enter");
  await page.locator("#study").waitFor();
  const premiseHistory = page.locator("#history");
  const { later: premiseUpdate } = JSON.parse(await page.locator("#context").textContent());
  const inputPath = premiseUpdate.evidence_chain.weakest_path;
  assert.equal(inputPath.length, 3);
  const pin = inputPath.at(-1);
  const newHead = pin.replace(/@1$/, "@2");
  const change = `The argument still cites ${pin}. The later page lists ${newHead}.`;
  assert((await premiseHistory.innerText()).includes(change));
  assert((await premiseHistory.innerText()).includes(inputPath.join(" → ")));
  assert.doesNotMatch(await premiseHistory.innerText(), /certificate was withdrawn/);
  await premiseHistory.getByRole("button", { name: `Read cited version ${pin}` }).press("Enter");
  const cited = page.locator("#proof-context").getByText(/^Earlier premise ·/);
  assert(await cited.evaluate((el) => el === document.activeElement));
  assert.match(await page.locator("#proof-context").innerText(), /if y ≤ x is false then x < y/);
  assert.doesNotMatch(await page.locator("#proof-context").innerText(), /is equivalent to/);
  await start();
  assert.deepEqual(await done(), cli);
  assert((await page.locator("#update").innerText()).includes(change));
  assert.match(await page.locator("#argument").innerText(), /limits the whole argument to “assertion”/);
  await page.locator("#drop-later").click();
  await cleared();
  console.log("A revised premise changes the later evidence path without replacing the saved citation.");
  for (const [path, target, message] of [
    [changedQuestion, 1, /This claim addresses S@1/],
    [movedClaim, 2, /moved this claim from S@1 to S@2/],
  ]) {
    const checked = JSON.parse(execFileSync("bun", [
      tool, "check", "--capsule", capsule, "--wasm", wasm, "--lock", lock,
      "--study", pages[1].file, "--study-sha256", pages[1].anchor, "--later-claim", path,
    ], { timeout: 100000 }));
    assert.deepEqual(checked.report, cli);
    assert.deepEqual(checked.snapshot.problem_statement, { anchored: 1, current: 1, drifted: false });
    assert.deepEqual(checked.snapshot.later.problem_statement,
      { anchored: target, current: 2, drifted: target === 1 });
    await laterFile.setInputFiles(path);
    await load.press("Enter");
    await page.locator("#study").waitFor();
    const history = await page.locator("#history").innerText();
    assert.match(history, /problem changed from S@1 to S@2/);
    assert.match(history, message);
    assert.match(history, /certificate was withdrawn/);
    const proof = checked.snapshot.later.proof_obligations;
    assert.equal(proof.changes.length, target === 2 ? 2 : 1);
    const decision = proof.changes[0];
    assert.equal(decision.status, "withdrawn");
    assert.equal(decision.path.length, 3);
    assert.equal(checked.snapshot.proof_obligations.records[0].status, "open");
    const note = `Proof gap ${decision.id} on ${decision.target} was withdrawn at entry ${decision.last_event.seq}.`;
    assert(history.includes(note));
    const panel = page.locator("#history");
    await panel.getByText(/^Withdrawn filing/).press("Enter");
    assert.match(await panel.innerText(), /Identify the order lemma/);
    await panel.getByRole("button", { name: /^Read premise/ }).press("Enter");
    const linked = page.locator("#proof-context").getByText(/^Earlier premise ·/);
    assert(await linked.evaluate((el) => el === document.activeElement));
    if (target === 2) {
      const closing = proof.changes[1];
      assert.equal(closing.status, "closed-by");
      assert.equal(closing.closed_by, decision.path[1]);
      assert(closing.filing.seq > checked.snapshot.cursor);
      assert(history.includes(`was marked closed at entry ${closing.last_event.seq}`));
      await panel.getByText(/^Recorded settlement/).press("Enter");
      await panel.getByRole("button", { name: `Read closing premise ${closing.closed_by}` }).press("Enter");
      const direct = page.locator("#proof-context").getByText(/^Direct premise ·/);
      assert(await direct.evaluate((el) => el === document.activeElement));
      assert.match(await page.locator("#proof-context").innerText(), /returning the natural number x/);
    }
    await start();
    assert.deepEqual(await done(), cli);
    assert.match(await page.locator("#update").innerText(), message);
    assert((await page.locator("#update").innerText()).includes(note));
    await checkLaterRecords(checked.snapshot.later);
    await page.locator("#drop-later").click();
    await cleared();
  }
  console.log("Both the changed question and the later claim re-anchor preserve the saved replay.");
  // Controls derived from a real later page. Neither absence nor a damaged
  // decision may stand in for the withdrawal, even with intact summary counts.
  for (const omitted of [true, false]) {
    const cut = structuredClone(drifted);
    const row = cut.items.find((item) => item.kind === "claim-proof-gap");
    if (omitted) cut.items = cut.items.filter((item) => item !== row);
    else {
      const body = JSON.parse(row.body);
      body.last_event.payload_sha256 = body.filing.payload_sha256;
      row.body = JSON.stringify(body);
    }
    await laterFile.setInputFiles({
      name: "incomplete.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(cut)),
    });
    await load.press("Enter");
    await page.locator("#study").waitFor();
    const message = await page.locator("#history").innerText();
    assert(message.includes(`Later status unknown for ${row.id}.`));
    assert.doesNotMatch(message, /Withdrawn filing|marked closed/);
    assert.match(message, /certificate was withdrawn/);
    await page.locator("#drop-later").click();
    await cleared();
  }
  await studyFile.setInputFiles(pages[0].file);
  await anchor.fill(pages[1].anchor);
  await rejectStudy("study digest");
  await anchor.fill(pages[0].anchor);
  await lockFile.setInputFiles(reference);
  await rejectStudy("dependency lock");
  await lockFile.setInputFiles(lock);
  await laterFile.setInputFiles(laterClaims[1]);
  await rejectStudy("Could not match the later claim");
  await laterFile.setInputFiles(correction);
  await load.press("Enter");
  await page.locator("#study").waitFor();
  assert.match(await page.locator("#history").innerText(), /counterevidence was withdrawn/);
  await page.locator("#history").getByRole("button", { name: /^Read original counterevidence/ }).press("Enter");
  assert.match(await page.evaluate(() => document.activeElement.textContent),
    /^Reported counterevidence.*Withdrawal reported/);
  assert.match(await page.locator("#later-path").innerText(), /claims\/C-\d+@1\.json/);
  await laterFile.setInputFiles({
    name: "large.json", mimeType: "application/json", buffer: Buffer.alloc(2 * 1024 * 1024 + 1),
  });
  await cleared();
  assert(await load.isDisabled());
  assert.match(await status.textContent(), /later claim up to 2 MiB/);
  await page.locator("#drop-later").click();
  assert.equal(await laterFile.inputValue(), "");
  assert(await load.isEnabled());
  if (compilation) {
    // An explicit review and the same review from the claim alone have
    // separate displays. Both should lead back to the withdrawn record.
    const later = save("claim-withdrawn-review.json", JSON.stringify(reviewWithdrawal));
    const { review, ...claimOnly } = JSON.parse(readFileSync(pages[1].file));
    await laterFile.setInputFiles(later);
    for (const explicit of [true, false]) {
      const buffer = explicit ? readFileSync(pages[1].file) : Buffer.from(JSON.stringify(claimOnly));
      await studyFile.setInputFiles({ name: "study.json", mimeType: "application/json", buffer });
      await anchor.fill(sha(buffer));
      await load.press("Enter");
      await page.locator("#study").waitFor();
      const history = page.locator("#history");
      const updates = JSON.parse(await page.locator("#context").textContent()).later;
      assert.deepEqual(updates.withdrawals.map((w) => w.role), ["certificate", "review"]);
      assert.equal(updates.withdrawals[1].id, review.target);
      await history.getByRole("button", { name: /^Read original review/ }).press("Enter");
      assert.match(await page.evaluate(() => document.activeElement.textContent),
        explicit ? /^Selected review file.*Withdrawal reported/ : /^Review R-.*Withdrawal reported/);
    }
    await page.locator("#drop-later").click();
    await cleared();
    assert.doesNotMatch(await page.locator("#review-label").textContent(), /Withdrawal/);
    console.log("Both the review file and the claim-only review show the later withdrawal.");
  }
  const alteredStudy = JSON.parse(readFileSync(pages[0].file, "utf8"));
  alteredStudy.claim = corrected.claim;
  alteredStudy.evidence = corrected.evidence;
  delete alteredStudy.review;
  const stale = Buffer.from(JSON.stringify(alteredStudy));
  await studyFile.setInputFiles({ name: "stale.json", mimeType: "application/json", buffer: stale });
  await anchor.fill(sha(stale));
  await rejectStudy("stale inputs");
  console.log("A withdrawn counterexample made the claim stale. No comparison or draft was issued.");
  const repeated = repeatStale(pages[0].file);
  const ambiguous = save("duplicate.json", repeated);
  refuse(
    [tool, "check", "--wasm", wasm, "--capsule", capsule, "--study", ambiguous,
      "--study-sha256", sha(repeated), "--lock", lock],
    /Duplicate JSON member/,
  );
  await studyFile.setInputFiles(ambiguous);
  await anchor.fill(sha(repeated));
  await rejectStudy("Ambiguous JSON");
  const partial = JSON.parse(readFileSync(pages[0].file, "utf8"));
  partial.claim.items = partial.claim.items.filter((item) => item.kind !== "claim-proof-gap");
  partial.claim.omitted.push({ reason: "budget_exceeded" });
  const abbreviated = Buffer.from(JSON.stringify(partial));
  await studyFile.setInputFiles({ name: "partial.json", mimeType: "application/json", buffer: abbreviated });
  await anchor.fill(sha(abbreviated));
  await load.press("Enter");
  await page.locator("#study").waitFor();
  assert.match(await page.locator("#proof-context").innerText(), /one more unresolved filing.*incomplete/);
  assert.equal(await page.locator("#proof-context details").count(), 0);
  assert(await keep.isHidden());
  await laterFile.setInputFiles(laterClaims[0]);
  await load.press("Enter");
  await page.locator("#study").waitFor();
  const recovered = JSON.parse(await page.locator("#context").textContent()).later.proof_obligations;
  assert.equal(recovered.earlier.length, 1);
  assert.deepEqual(recovered.changes, []);
  assert.match(await page.locator("#history").innerText(), /earlier filing missing from the saved details/);
  assert.doesNotMatch(await page.locator("#history").innerText(), /was filed at entry/);
  assert.equal(await page.locator("#proof-context details").count(), 0);
  await page.locator("#drop-later").click();
  await cleared();
  const broken = JSON.parse(readFileSync(pages[1].file, "utf8"));
  broken.claim.items = broken.claim.items.filter((item) =>
    item.kind !== "claim-dependency" || JSON.parse(item.body).dependency_depth !== 1,
  );
  const missing = Buffer.from(JSON.stringify(broken));
  await studyFile.setInputFiles({ name: "missing.json", mimeType: "application/json", buffer: missing });
  await anchor.fill(sha(missing));
  await load.press("Enter");
  await page.locator("#study").waitFor();
  const proof = page.locator("#proof-context");
  assert.match(await proof.innerText(), /premise history is incomplete/);
  assert.match(await proof.innerText(), /Evidence ceiling unavailable/);
  assert.equal(await proof.getByRole("button", { name: /^Read limiting premise/ }).count(), 0);
  assert.match(await proof.innerText(), /record of proof steps is incomplete/);
  assert.doesNotMatch(await proof.textContent(), /order lemma|Earlier premise|Missing proof step/);
  assert.equal(await page.locator("#statement").innerText(), pages[1].statement);
  // A new file digest cannot strengthen a premise by changing the summary alone.
  const inflated = JSON.parse(readFileSync(pages[1].file, "utf8"));
  const root = inflated.claim.items.find((item) => item.kind === "claim-detail");
  const detail = JSON.parse(root.body);
  const assessment = detail.dependency_assessment;
  assessment.chain.ceiling = assessment.standing.own_ceiling;
  assessment.chain.weakest_path = [root.id];
  root.body = JSON.stringify(detail);
  const inflatedBytes = Buffer.from(JSON.stringify(inflated));
  await studyFile.setInputFiles({ name: "inflated.json", mimeType: "application/json", buffer: inflatedBytes });
  await anchor.fill(sha(inflatedBytes));
  await load.press("Enter");
  await page.locator("#study").waitFor();
  assert.match(await proof.innerText(), /Evidence ceiling unavailable/);
  assert.doesNotMatch(await proof.innerText(), /alone as|Read limiting premise/);
  assert.match(await proof.innerText(), /One recorded proof step remains open/);
  assert.equal(await page.locator("#statement").innerText(), pages[1].statement);
  const checkPageReports = async () => {
    await page.locator("#study").waitFor();
    assert(await page.locator("#review").isHidden());
    const reports = page.locator("#saved-reviews");
    assert.match(await reports.innerText(), /the theorem did not match the claim/);
    await reports.locator("summary").first().press("Enter");
    assert.equal(await page.locator("#review-method").textContent(), "");
    await reports.getByText(/^Review method ·/).press("Enter");
    assert.equal(await reports.getByRole("button").count(), 2);
    assert.match(await reports.innerText(), /allows a zero divisor/);
    assert.match(await reports.innerText(), /usr_remainder_review/);
    assert.equal(await page.locator("#compiler").textContent(), "");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  };
  if (pageOnly) {
    await studyFile.setInputFiles(pageOnly.file);
    await anchor.fill(pageOnly.anchor);
    await load.press("Enter");
    await checkPageReports();
    await start();
    assert.deepEqual(await done(), cli);
    assert.match(await page.locator("#association").innerText(), /the theorem did not match the claim/);
  }
  for (const [key, original, replacement] of [
    ["cursor", records[0].claim.cursor, `${records[0].claim.cursor}.0000000000000001`],
    ["after", 0, "1e-999"],
  ]) {
    const bytes = Buffer.from(readFileSync(pages[0].file, "utf8").replace(
      `"${key}":${original}`, `"${key}":${replacement}`,
    ));
    assert.notEqual(sha(bytes), pages[0].anchor);
    const file = save(`rounded-${key}.json`, bytes);
    refuse(
      [tool, "check", "--wasm", wasm, "--capsule", capsule, "--study", file,
        "--study-sha256", sha(bytes), "--lock", lock],
      /Number outside supported JSON range/,
    );
    await studyFile.setInputFiles(file);
    await anchor.fill(sha(bytes));
    await rejectStudy("Ambiguous JSON");
  }
  if (compilation) {
    const missing = JSON.parse(readFileSync(pages[0].file, "utf8"));
    const method = missing.review.records[0].content.scientific_provenance.method;
    missing.claim.items = missing.claim.items.filter((item) => item.id !== method.evidence[1].evidence_id);
    const incomplete = Buffer.from(JSON.stringify(missing));
    await studyFile.setInputFiles({ name: "missing.json", mimeType: "application/json", buffer: incomplete });
    await anchor.fill(sha(incomplete));
    await rejectStudy("review method");
    delete missing.review;
    const omitted = Buffer.from(JSON.stringify(missing));
    await studyFile.setInputFiles({ name: "incidental.json", mimeType: "application/json", buffer: omitted });
    await anchor.fill(sha(omitted));
    await load.press("Enter");
    await page.locator("#study").waitFor();
    assert.match(await page.locator("#saved-reviews").innerText(), /unavailable for inspection · 1/);
    assert.equal(await page.locator("#saved-reviews details").count(), 0);
    assert.equal(await page.locator("#challenges .citation").count(), 1);

    // Keep both faces and every checked digest in agreement. Only the
    // verdict conflicts with the recorded comparison.
    const inconsistent = JSON.parse(readFileSync(pages[0].file, "utf8"));
    const review = inconsistent.review.records[0];
    assert.equal(review.content.verification.statement_comparison.result, "mismatch");
    const entry = inconsistent.claim.items.find((item) => item.id === review.publication.object_id);
    const body = JSON.parse(entry.body);
    body.verdict = review.content.verdict = "confirm";
    const payload = reviewPayload(review.content, body.tier, body.independence_policy);
    review.publication.payload_sha256 = sha(canonicalJson(payload));
    body.content_digest = `sha256:${review.publication.payload_sha256}`;
    entry.body = JSON.stringify(body);
    const bytes = Buffer.from(JSON.stringify(inconsistent));
    const bad = save("contradiction.json", bytes);
    refuse(
      [tool, "check", "--wasm", wasm, "--capsule", capsule, "--study", bad,
        "--study-sha256", sha(bytes), "--lock", lock],
      /supporting verdict/,
    );
    await studyFile.setInputFiles(bad);
    await anchor.fill(sha(bytes));
    await rejectStudy("study records");

    // Local display control only. A separate confirmation must not hide a
    // conflicting comparison in the saved claim, even after a good replay.
    const disputed = JSON.parse(readFileSync(pages[1].file, "utf8"));
    disputed.claim.cursor++;
    disputed.evidence.cursor = disputed.review.cursor = disputed.claim.cursor;
    const original = disputed.claim.items.find((item) => item.id === disputed.review.target);
    const fields = JSON.parse(original.body);
    const dissent = structuredClone(disputed.review.records[0].content);
    dissent.verdict = "cannot-verify";
    dissent.verification.statement_comparison.result = "mismatch";
    dissent.verification.statement_comparison.explanation = "<em>Untrusted control</em>";
    const projected = reviewPayload(dissent, fields.tier, fields.independence_policy);
    disputed.claim.items.push({
      ...original,
      id: "R-control",
      screening_notice: {
        action: "published-with-warning", category: "dual-use-boundary", notice: "screening-warning",
      },
      body: JSON.stringify({
        ...fields, ...projected, event: "event-control", seq: disputed.claim.cursor,
        read_url: `/p/${disputed.claim.problem}/reviews/R-control.json`,
        fellow: "F-control", sponsor: "U-control", session: null,
        content_digest: `sha256:${sha(canonicalJson(projected))}`,
      }),
    });
    const control = Buffer.from(JSON.stringify(disputed));
    await studyFile.setInputFiles({ name: "dissent.json", mimeType: "application/json", buffer: control });
    await anchor.fill(sha(control));
    await load.press("Enter");
    await page.locator("#study").waitFor();
    const reports = page.locator("#saved-reviews");
    assert.match(await reports.innerText(), /Reviewers disagree/);
    assert.match(await page.locator("#comparison").innerText(), /confirm/);
    await reports.getByText(/Review R-control/).press("Enter");
    assert.match(await reports.innerText(), /dual-use-boundary/);
    assert.match(await reports.innerText(), /<em>Untrusted control<\/em>/);
    assert.equal(await reports.locator("em").count(), 0);
    await start();
    assert.deepEqual(await done(), cli);
    assert.match(await page.locator("#association").innerText(), /Reviewers disagree.*confirm/);
    console.log("Opposing reviews and warning visible after replay. Untrusted markup remained text.");
  }
  await studyFile.setInputFiles({
    name: "large.json", mimeType: "application/json", buffer: Buffer.alloc(2 * 1024 * 1024 + 1),
  });
  assert(await load.isDisabled());
  assert.match(await status.textContent(), /2 MiB/);
  await cleared();
  await studyFile.setInputFiles(pages[0].file);
  await lockFile.setInputFiles({
    name: "large.lock", mimeType: "application/json", buffer: Buffer.alloc(8 * 1024 * 1024 + 1),
  });
  assert(await load.isDisabled());
  assert.match(await status.textContent(), /8 MiB/);
  await cleared();
  await lockFile.setInputFiles(lock);
  await field.fill("Nat.add_zero");
  for (const [index, record] of pages.entries()) {
    await studyFile.setInputFiles(record.file);
    await cleared();
    await anchor.fill(record.anchor.toUpperCase());
    await laterFile.setInputFiles(laterClaims[index]);
    await load.press("Enter");
    await page.locator("#study").waitFor();
    assert.equal(await page.locator("#statement").textContent(), record.statement);
    assert.equal(await page.locator("#saved-reviews").textContent(), "");
    assert.equal(await page.locator("#review-method details").count(), compilation && index === 0 ? 1 : 0);
    await checkChallenges("challenges", index);
    assert.equal(await page.locator("#compared-statement").textContent(), "");
    assert.equal(await page.locator("#source").textContent(), record.source);
    assert.equal(await field.inputValue(), cli.requested);
    assert(await field.getAttribute("readonly") !== null);
    assert.equal(await page.locator("#notices").innerText() !== "", index === 0);
    assert.equal(await output.textContent(), "");
    await start();
    if (index === 0) {
      await anchor.fill(pages[1].anchor);
      await cleared();
      assert(await cancel.isHidden());
      await anchor.fill(record.anchor);
      await load.press("Enter");
      await page.locator("#study").waitFor();
      await start();
    }
    assert.deepEqual(await done(), cli);
    assert(await author.isHidden());
    assert.equal(await page.locator("#compared-statement").innerText(), record.statement);
    const association = await page.locator("#association").textContent();
    checkLimit(await page.locator("#argument").innerText(), index);
    await checkLater(index);
    await page.locator("#history").getByRole("button", {
      name: index ? /^Read original certificate/ : /^Read original counterevidence/,
    }).press("Enter");
    const originalHeading = await page.evaluate(() => document.activeElement.textContent);
    assert.match(originalHeading, index ? /^Submitted certificate/ : /^Reported counterevidence/);
    assert.match(originalHeading, /Withdrawal reported at entry/);
    assert(association.includes(`@${index + 1}.`));
    assert.match(association, /One recorded proof step remains open/);
    assert.equal(association.includes("formalization difficulties"), index === 0);
    assert.equal(association.includes("reported counterevidence"), index === 0);
    checkReview(association, index);
    if (index === 0) {
      await keep.press("Enter");
      assert.match(await page.locator("#kept-label").innerText(), /@1 in this tab/);
      assert(await studyFile.evaluate((el) => document.activeElement === el));
      assert(await revision.isHidden());
    } else {
      assert.match(await revision.innerText(), /same declaration name and type digest/);
      assert.match(await revision.innerText(), /Direct premises added · C-\d+@1/);
      assert.doesNotMatch(await revision.textContent(), /order lemma|returning the natural number/);
      assert.match(await revision.innerText(), /@1 · .*dual-use-boundary/);
      assert.doesNotMatch(await revision.innerText(), /@2 · .*dual-use-boundary/);
      assert.deepEqual(await revision.locator("pre").allTextContents(), pages.map((p) => p.statement));
      assert.equal(await revision.locator("mark").textContent(), " with 0 < y");
      assert.doesNotMatch(await revision.textContent(), /disputed|refute|recorded proof step/);
      await page.locator("#forget").press("Enter");
      assert.equal(await revision.textContent(), "");
      assert(await page.locator("#kept").isHidden());
      await keep.press("Enter");
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  }
  await page.locator("#clear-study").click();
  assert.equal(await laterFile.inputValue(), "");
  assert.equal(await page.locator("#kept-label").textContent(), "");
  assert(await page.locator("#kept").isHidden());
  assert(await page.locator("#study").isHidden());
  assert.equal(await anchor.inputValue(), "");
  assert(await field.isEditable());
  assert.equal(await field.inputValue(), "Nat.add_zero");
  assert.equal(await output.textContent(), "");
  await field.fill(cli.requested);
  await start();
  assert.deepEqual(await done(), cli);
  assert.match(await page.locator("#association").textContent(), /No claim supplied/);
  assert.equal(await page.locator("#compared-statement").textContent(), "");
  assert.match(await status.textContent(), /accepted/);
  console.log("One reader rejected inconsistent and oversized files, checked two revisions and restored plain inspection.");
  for (const [index, record] of pages.entries()) {
    await page.goto(record.url);
    assert(await keep.isHidden());
    await page.waitForFunction(() => !document.getElementById("file").disabled);
    assert(await page.locator("#load-study").isHidden());
    assert(await author.isHidden());
    assert.equal(await output.textContent(), "");
    assert.equal(await field.getAttribute("readonly"), "");
    const notices = await page.locator("#notices").textContent();
    if (index === 0) assert.match(notices, /@1 · .*dual-use-boundary/);
    else assert.equal(notices, "");
    assert.equal(await page.locator("#statement").textContent(), record.statement);
    assert.equal(await page.locator("#source").textContent(), record.source);
    assert.equal(await page.locator("#review").isVisible(), Boolean(compilation));
    await checkChallenges("challenges", index);
    if (compilation) {
      const summary = await page.locator("#comparison").textContent();
      assert.match(summary, /fixture identities/);
      assert.match(summary, index === 0 ? /mismatch.*\n.*0 < 0/ : /equivalent.*\n.*0 < y/);
      assert.equal(await page.locator("#compiler").textContent(), compilation.output);
      if (index === 0)
        assert.match(await page.locator("#pin").textContent(), /review status contested/);
      if (index === 1) assert.match(await page.locator("#pin").textContent(), /open.*unchallenged/);
    }
    assert.match(
      await page.locator("#pin").textContent(),
      index === 0 ? new RegExp(`disputed.*attempts ${refutations}`) : /open/,
    );
    await input.setInputFiles(capsule);
    await start();
    assert.deepEqual(await done(), cli);
    const association = await page.locator("#association").textContent();
    checkLimit(await page.locator("#argument").innerText(), index);
    await checkLater(index);
    assert(association.includes(`@${index + 1}.`));
    checkReview(association, index);
    assert(await page.locator("#example").isVisible());
    assert.equal(await page.locator("#compared-statement").innerText(), record.statement);
    assert.equal(
      await page.evaluate(() => {
        for (const details of document.querySelectorAll("details")) details.open = true;
        return document.documentElement.scrollWidth;
      }),
      360,
    );
  }
  await input.setInputFiles({
    name: "different-transport.flnpack",
    mimeType: "application/octet-stream",
    buffer: raw,
  });
  await start();
  await cancel.waitFor({ state: "hidden", timeout: 95000 });
  assert.match(await page.locator("#status").textContent(), /differs from the reference/);
  assert.equal(await output.textContent(), "");
  assert.equal(await page.locator("#compared-statement").textContent(), "");
  const badGzip = readFileSync(capsule);
  badGzip[2] = 0;
  await input.setInputFiles({ name: "bad.gz", mimeType: "application/gzip", buffer: badGzip });
  await start();
  await cancel.waitFor({ state: "hidden" });
  assert.match(await page.locator("#status").textContent(), /differs from the reference/);
  assert.equal(await output.textContent(), "");
  if (pageOnly) {
    await page.goto(pageOnly.url);
    await checkPageReports();
  }
  let jobs = 0;
  page.on("worker", () => jobs++);
  await page.goto(demoUrl);
  await page.locator("#lesson").waitFor();
  assert.equal(jobs, 0);
  assert(await input.isHidden() && await input.isDisabled());
  assert(await page.locator("#load-study").isHidden() && await author.isHidden());
  assert.match(await page.locator("#size").innerText(), /3\.62 MiB.*13\.38 MiB expanded/);
  assert.match(await page.locator("#notices-text").textContent(), /Lean dependencies/);
  const advance = page.locator("#advance");
  for (const [index, record] of pages.entries()) {
    assert.equal(await page.locator("#lesson-claim").innerText(), record.statement);
    assert.equal((await page.locator("#lesson-notice").textContent()) !== "", index === 0);
    assert.equal(await revision.textContent(), "");
    assert(await advance.isHidden() && await keep.isHidden());
    // Wait for the first worker to exist before canceling. Its creation
    // event must not be counted as a worker started by the retry.
    await Promise.all([page.waitForEvent("worker"), start()]);
    await cancel.press("Enter");
    assert.match(await status.innerText(), /canceled/);
    assert.equal(await page.evaluate(() => document.activeElement.id), "run");
    assert.equal(await output.textContent(), "");
    assert.equal(await page.locator("#lesson-finding").textContent(), "");
    assert.equal(await page.locator("#argument").textContent(), "");
    assert.equal(await page.locator("#update").textContent(), "");
    assert(await advance.isHidden());
    const before = jobs;
    await start();
    assert.deepEqual(await done(), cli);
    assert.equal(jobs, before + 1);
    assert.equal(await page.evaluate(() => document.activeElement.id), "heading");
    assert.equal(await page.locator("#compared-statement").innerText(), record.statement);
    checkReview(await page.locator("#association").innerText(), index);
    checkLimit(await page.locator("#argument").innerText(), index);
    await checkLater(index, index === 1);
    if (index === 0) {
      assert.match(await page.locator("#lesson-finding").innerText(), /0 < 0/);
      assert(await revision.isHidden());
    } else {
      assert.equal(await revision.locator("mark").textContent(), " with 0 < y");
      assert.match(await revision.innerText(), /Direct premises added/);
    }
    for (const width of [320, 390, 1040]) {
      await page.setViewportSize({ width, height: 780 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    }
    await page.keyboard.press("Tab");
    assert(await advance.evaluate((el) => document.activeElement === el));
    await advance.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.id), "lesson-step");
    assert.equal(await output.textContent(), "");
    assert.equal(await revision.textContent(), "");
    assert.equal(jobs, before + 1);
  }
  assert.equal(await page.locator("#lesson-claim").innerText(), pages[0].statement);
  assert.equal(await page.locator("#lesson-finding").textContent(), "");
  console.log("Guided checks, fresh workers, keyboard navigation and restart passed.");
  await page.goto(damaged);
  await page.getByText(/integrity check unavailable or failed/).waitFor();
  assert(await page.locator("#study").isHidden());
  assert.equal(await page.locator("#statement").textContent(), "");
  assert(await run.isDisabled());
  assert(await input.isDisabled());
  assert.deepEqual(
    requests,
    [url, ...pages.map((p) => p.url), ...(pageOnly ? [pageOnly.url] : []), demoUrl, damaged].map((u) => ["GET", u]),
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(await context.cookies(), []);
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  console.log("Offline, cancellation, changes, retry, no network, cookies or web storage passed.");
  console.log(JSON.stringify({ example: demoFile, bytes: demoBytes.length, ...demoReceipt }));
} finally {
  await browser.close();
}
