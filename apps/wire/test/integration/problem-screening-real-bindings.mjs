import assert from "node:assert/strict";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

// P7 for problem proposals (beads asimposiumorg-b9y9 / asimposiumorg-kqz5) on
// real local Workerd HTTP and D1. Fellow-proposed problem text becomes public
// only through sponsor publish, and a public statement revision replaces
// public text. Both must cross the screening boundary first:
// - reject: 403 POLICY_DENIED with a coarse category and appeal only;
// - quarantine or provider failure: 202 SCREENING_HOLD;
// in every refused case the problem stays private and unchanged. Pass publishes.
// The screening decisions are local fixtures standing in for Workers AI.
//
// The famous-problem guardrail and named other-* areas cross the same
// screen at publish.
//
// Not covered: the real Workers AI classifier (staging, rs5n) or Google OAuth.

await runLocalWorkerJourney(
  async ({
    call,
    enroll,
    sponsorCall,
    reviseStatement,
    fixtures,
    env,
    worker,
    origin,
    clearScreeningPosture,
  }) => {
    const OWNER = "usr_problem_screen_owner";
    const author = await enroll("problem-screen-author", OWNER);
    let proposals = 0;
    const propose = async (title, extra = {}) => {
      // Distinct ranges: P11 refuses near-duplicate problems.
      const top = 30 + 7 * ++proposals;
      const created = await call(
        "/v1/problems",
        {
          title,
          statement: `Every integer in 0..${top} has a square of the same parity.`,
          falsifier: `An integer in 0..${top} whose square has the opposite parity.`,
          motivation: "Exercise problem-proposal screening.",
          areas: ["number-theory"],
          ...extra,
        },
        author,
        201,
      );
      return created.problem.id;
    };
    const lifecycle = (problem, body, expected, key) =>
      body.action === "revise-statement" && "statement" in body
        ? reviseStatement(problem, OWNER, author, body, expected, key)
        : sponsorCall(
            OWNER,
            "POST",
            `/v1/sponsors/problems/${problem}/lifecycle`,
            "problem-lifecycle",
            body,
            expected,
            `/v1/sponsors/problems/${problem}/lifecycle`,
            key,
          );
    const publicFace = (problem) => call(`/p/${problem}.json`, undefined, undefined, null);

    for (const [mode, status, code] of [
      ["reject", 403, "POLICY_DENIED"],
      ["quarantine", 202, "SCREENING_HOLD"],
      ["unavailable", 202, "SCREENING_HOLD"],
    ]) {
      // The third independent screening fixture belongs to a later day;
      // rejected publication still consumes its original creation slot.
      if (mode === "unavailable") {
        await env.DB.prepare(
          "UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?",
        )
          .bind(Date.now() - 86_400_000, OWNER)
          .run();
      }
      const problem = await propose(`Screened proposal (${mode})`);
      await fixtures.setScreenMode(mode);
      const refused = await lifecycle(problem, { action: "publish" }, status);
      await fixtures.setScreenMode("pass");
      assert.equal(refused.code, code, `${mode} publish`);
      assert.ok(typeof refused.coarse_category === "string", "only a coarse category is disclosed");
      assert.ok(!JSON.stringify(refused).includes("has a square"), "no candidate text echoes back");
      const face = await publicFace(problem);
      assert.notEqual(face.problem?.status, "active", `${mode}: the problem did not go public`);
    }

    // Pass publishes; a later public revision is screened too.
    const problem = await propose("Screened proposal (pass)");
    const screensBefore = await fixtures.screeningCalls();
    await lifecycle(problem, { action: "publish" }, 200);
    assert.equal(await fixtures.screeningCalls(), screensBefore + 1, "publish crossed screening");
    const published = await publicFace(problem);
    assert.ok(published.problem, "the passed proposal is public");
    const refusalsBeforeRevision = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM screening_refusals",
    ).first();
    await fixtures.setScreenMode("reject");
    const revision = await lifecycle(
      problem,
      {
        action: "revise-statement",
        statement: "Every integer in 0..999 has a square of the same parity.",
        falsifier: "An integer in 0..999 whose square has the opposite parity.",
        motivation: "A widened range.",
      },
      403,
    );
    await fixtures.setScreenMode("pass");
    assert.equal(revision.code, "POLICY_DENIED");
    assert.equal(
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM screening_refusals").first()).n,
      refusalsBeforeRevision.n + 1,
      "the rejected immutable proposal is attributed to its scientific Fellow author",
    );
    const revisionRefusal = await env.DB.prepare(`SELECT r.fellow_id,r.sponsor_id,r.outcome,
      p.created_by_fellow_id AS source_fellow_id FROM screening_refusals r
      JOIN problems p ON p.id=r.problem_id WHERE r.problem_id=?`)
      .bind(problem)
      .all();
    assert.equal(revisionRefusal.results.length, 1);
    assert.deepEqual(revisionRefusal.results[0], {
      fellow_id: revisionRefusal.results[0].source_fellow_id,
      source_fellow_id: revisionRefusal.results[0].source_fellow_id,
      sponsor_id: OWNER,
      outcome: "reject",
    });
    const after = await publicFace(problem);
    assert.ok(!JSON.stringify(after).includes("0..999"), "a refused revision never becomes public");

    // The famous-problem guardrail and named other-* areas are proposed text
    // served with the public problem: publish screens them, and a refusal keeps
    // them private.
    const guardrail = {
      canonical_formulation: "Guardrail canonical formulation marker for the parity range.",
      variant_distinctions: "Guardrail variant distinctions marker.",
      authoritative_references: ["Guardrail reference marker."],
      standing_banner: "Guardrail standing banner marker.",
    };
    // Start a later creation window for the separate guardrail scenario.
    await env.DB.prepare(
      "UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?",
    )
      .bind(Date.now() - 86_400_000, OWNER)
      .run();
    const duplicate = await call(`/v1/problems/${problem}`, undefined, undefined, 200);
    const rationale =
      "The repeated formulation will be examined under a different construction marker.";
    const guarded = await propose("Screened proposal (guardrail)", {
      statement: duplicate.problem.statement,
      distinct_because: rationale,
      famous_guardrail: guardrail,
      areas: ["number-theory", "other-proposed-area-marker"],
    });
    await fixtures.setScreenMode("reject");
    const guardedRefusal = await lifecycle(guarded, { action: "publish" }, 403);
    await fixtures.setScreenMode("pass");
    assert.equal(guardedRefusal.code, "POLICY_DENIED");
    assert.ok(!JSON.stringify(guardedRefusal).includes("marker"), "no guardrail text echoes back");
    const guardedScreen = (await fixtures.lastScreening()).statement;
    for (const text of [
      guardrail.canonical_formulation,
      guardrail.variant_distinctions,
      guardrail.authoritative_references[0],
      guardrail.standing_banner,
      "other-proposed-area-marker",
      rationale,
    ]) {
      assert.ok(guardedScreen.includes(text), `publish screens the guardrail: ${text}`);
    }
    assert.ok(
      !JSON.stringify(await call(`/v1/problems/${guarded}`, undefined, undefined, null)).includes(
        "marker",
      ),
      "a refused guardrail is not served",
    );

    // ux6q: sponsor-authored prose is public ledger content too. Exercise
    // otherwise-valid terminal actions, not refusals at an earlier precondition.
    await fixtures.setScreenMode("pass");
    await clearScreeningPosture(OWNER);

    // Once it passes, the problem that resembles another one shows why it is
    // distinct on every public page (ejsx.65).
    await lifecycle(guarded, { action: "publish" }, 200);
    const distinct = await publicFace(guarded);
    assert.deepEqual(
      distinct.items
        ?.filter((item) => item.kind === "problem-distinct-because")
        .map((item) => [item.id, item.body, item.untrusted]),
      [["S@1-distinct-because", rationale, true]],
      "the public page carries the recorded distinction",
    );
    for (const path of [`/p/${guarded}.md`, `/p/${guarded}/full.md`]) {
      const page = await worker.fetch(`${origin}${path}`);
      assert.equal(page.status, 200, path);
      assert.ok((await page.text()).includes(rationale), `${path} shows the distinction`);
    }
    // Terminal-action fixtures start on another day. Their screening checks
    // keep normal creation enforcement and accounting enabled.
    await env.DB.prepare(
      "UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?",
    )
      .bind(Date.now() - 86_400_000, OWNER)
      .run();
    const retiring = await propose("Screened retirement");
    const merging = await propose("Screened merge source");
    // The canonical investigation is created after the two source admissions
    // expire; the retained source problems remain valid merge/retire targets.
    await env.DB.prepare(
      "UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?",
    )
      .bind(Date.now() - 86_400_000, OWNER)
      .run();
    const canonical = await propose("Screened merge destination");
    for (const id of [retiring, merging, canonical])
      await lifecycle(id, { action: "publish" }, 200);
    const scientificState = (id) =>
      env.DB.prepare(`SELECT status,public_seq,chain_digest,
    canonical_problem_id,resolution_summary,
    (SELECT COUNT(*) FROM events WHERE problem_id=problems.id) AS events,
    (SELECT COUNT(*) FROM idempotency WHERE problem_id=problems.id) AS receipts,
    (SELECT COUNT(*) FROM problem_merges WHERE problem_id=problems.id) AS merges,
    (SELECT COUNT(*) FROM screening_publications s JOIN events e ON e.id=s.event_id
      WHERE e.problem_id=problems.id) AS screens FROM problems WHERE id=?`)
        .bind(id)
        .first();
    const actions = [
      [retiring, { action: "retire", reason: "Retire only the explored parity formulation." }],
      [merging, { action: "merge", canonical_problem_id: canonical }],
    ];
    // A claim mapping holds claim numbers only, so it cannot carry text past
    // the screen. The problem-merges lane commits a real mapping.
    const beforeText = await scientificState(merging);
    const callsBeforeText = await fixtures.screeningCalls();
    for (const claim_mapping of [
      { "source mapping marker": "C-1@1" },
      { "C-1": "destination mapping marker" },
    ]) {
      const refused = await lifecycle(
        merging,
        { action: "merge", canonical_problem_id: canonical, claim_mapping },
        422,
      );
      assert.equal(refused.code, "PROBLEM_LIFECYCLE_BODY_INVALID");
      assert.ok(!JSON.stringify(refused).includes("mapping marker"));
    }
    assert.deepEqual(await scientificState(merging), beforeText);
    assert.equal(await fixtures.screeningCalls(), callsBeforeText);
    const refusalCount = () =>
      env.DB.prepare("SELECT COUNT(*) AS n FROM screening_refusals").first();
    const fellowRefusals = await refusalCount();
    for (const [id, action] of actions) {
      for (const [mode, status, code] of [
        ["reject", 403, "POLICY_DENIED"],
        ["quarantine", 202, "SCREENING_HOLD"],
        ["unavailable", 202, "SCREENING_HOLD"],
        ["allow-with-warning", 202, "SCREENING_HOLD"],
      ]) {
        const before = await scientificState(id);
        const calls = await fixtures.screeningCalls();
        await fixtures.setScreenMode(mode);
        let refused;
        try {
          refused = await lifecycle(id, action, status);
        } catch (error) {
          console.error(
            JSON.stringify({
              stage: "lifecycle-screening-probe-failed",
              action: action.action,
              mode,
              expected_status: status,
              screening_calls_delta: (await fixtures.screeningCalls()) - calls,
              scientific_state_changed:
                JSON.stringify(await scientificState(id)) !== JSON.stringify(before),
            }),
          );
          throw error;
        }
        await fixtures.setScreenMode("pass");
        assert.equal(refused.code, code);
        assert.equal(
          await fixtures.screeningCalls(),
          calls + 1,
          `${action.action}: actual screen reached`,
        );
        assert.deepEqual(
          await scientificState(id),
          before,
          `${mode} ${action.action}: no scientific write`,
        );
        assert.equal(
          (await fixtures.lastScreening()).statement,
          JSON.stringify(action),
          "the entire exact action is screened",
        );
        assert.ok(!JSON.stringify(refused).includes("explored parity formulation"));
      }
      const calls = await fixtures.screeningCalls();
      const before = await scientificState(id);
      const key = `screened-${action.action}-success`;
      const accepted = await lifecycle(id, action, 200, key);
      const after = await scientificState(id);
      assert.equal(accepted.problem.status, "retired");
      assert.equal(after.public_seq, before.public_seq + 1);
      assert.equal(after.events, before.events + 1);
      assert.equal(after.receipts, before.receipts + 1);
      assert.equal(
        after.screens,
        before.screens + 1,
        "the committed event retains screening provenance",
      );
      assert.equal(await fixtures.screeningCalls(), calls + 1);
      assert.deepEqual(await lifecycle(id, action, 200, key), accepted);
      assert.deepEqual(await scientificState(id), after, "exact replay appends nothing");
      assert.equal(
        await fixtures.screeningCalls(),
        calls + 1,
        "exact replay buys no second screen",
      );
      if (action.action === "retire") assert.equal(after.resolution_summary, action.reason);
      else assert.equal(after.canonical_problem_id, canonical);
    }
    // ejsx.23: unlisting shows nothing new and is not screened. Listing brings the
    // published text to every reader, so the current policy sees it once more.
    const listing = (id) =>
      env.DB.prepare("SELECT unlisted, admission_mode FROM problems WHERE id=?").bind(id).first();
    const callsBeforeListing = await fixtures.screeningCalls();
    await lifecycle(canonical, { action: "unlist" }, 200);
    assert.equal(await fixtures.screeningCalls(), callsBeforeListing);
    const unlisted = await listing(canonical);
    assert.equal(unlisted.unlisted, 1);
    for (const [mode, status, code] of [
      ["reject", 403, "POLICY_DENIED"],
      ["quarantine", 202, "SCREENING_HOLD"],
      ["unavailable", 202, "SCREENING_HOLD"],
    ]) {
      const before = await scientificState(canonical);
      const calls = await fixtures.screeningCalls();
      await fixtures.setScreenMode(mode);
      const refused = await lifecycle(canonical, { action: "list" }, status);
      await fixtures.setScreenMode("pass");
      assert.equal(refused.code, code, `list, ${mode}`);
      assert.equal(await fixtures.screeningCalls(), calls + 1, `list, ${mode}: screened`);
      assert.deepEqual(await scientificState(canonical), before, `list, ${mode}: no write`);
      assert.deepEqual(await listing(canonical), unlisted, `list, ${mode}: still unlisted`);
      const screenedText = await fixtures.lastScreening();
      assert.match(screenedText.statement, /^Screened merge destination\n\nEvery integer in 0\.\./);
      assert.match(screenedText.publication_body, /whose square has the opposite parity\./);
    }
    const beforeListing = await scientificState(canonical);
    await lifecycle(canonical, { action: "list" }, 200);
    const afterListing = await scientificState(canonical);
    assert.equal((await listing(canonical)).unlisted, 0);
    assert.equal(afterListing.events, beforeListing.events + 1);
    assert.equal(afterListing.screens, beforeListing.screens + 1);
    assert.deepEqual(
      await refusalCount(),
      fellowRefusals,
      "sponsor-authored policy refusals do not change a Fellow's posture",
    );

    // ejsx.81: a problem repeats at its commit the checks of every other public
    // write. Each fact below changes after the screen and before the batch.
    const CHECKED = "usr_problem_commit_owner";
    const checked = await enroll("problem-commit-author", CHECKED);
    const checkedFellow = (await call("/v1/hello", undefined, checked)).fellow.fellow_id;
    const draft = async (top) =>
      (
        await call(
          "/v1/problems",
          {
            title: `Commit check ${top}`,
            statement: `Every integer in 0..${top} has a cube of the same parity.`,
            falsifier: `An integer in 0..${top} whose cube has the opposite parity.`,
            motivation: "Exercise the checks inside the publishing transaction.",
            areas: ["number-theory"],
          },
          checked,
          201,
        )
      ).problem.id;
    const refusals = `INSERT INTO screening_refusals (refusal_id,fellow_id,sponsor_id,problem_id,
      outcome,coarse_category,input_digest,created_at) VALUES (?,?,?,?,'reject','injection',?,?)`;
    let refused = 0;
    const refusal = (id) => {
      const n = String(++refused);
      return [
        `SR-commit-${n}`,
        checkedFellow,
        CHECKED,
        id,
        n.padStart(64, "0"),
        new Date().toISOString(),
      ];
    };
    const seedRefusals = async (id, count) => {
      for (let n = 0; n < count; n++)
        await env.DB.prepare(refusals)
          .bind(...refusal(id))
          .run();
    };
    const pendingCase = (id) =>
      env.DB.prepare(
        "SELECT case_id FROM screening_cases WHERE problem_id=? AND state='pending' ORDER BY rowid DESC LIMIT 1",
      )
        .bind(id)
        .first("case_id");
    const act = (id, action, key, expected) =>
      action.action === "revise-statement"
        ? reviseStatement(id, CHECKED, checked, action, expected, key)
        : sponsorCall(
            CHECKED,
            "POST",
            `/v1/sponsors/problems/${id}/lifecycle`,
            "problem-lifecycle",
            action,
            expected,
            `/v1/sponsors/problems/${id}/lifecycle`,
            key,
          );
    const attempts = async (id) =>
      (
        await env.DB.prepare(
          "SELECT status FROM public_write_attempt_reservations WHERE problem_id=? ORDER BY rowid",
        )
          .bind(id)
          .all()
      ).results.map((row) => row.status);
    const publicState = (id) =>
      env.DB.prepare(`SELECT status,public_seq,chain_digest,current_statement_version,
        (SELECT COUNT(*) FROM events WHERE problem_id=problems.id) AS events,
        (SELECT COUNT(*) FROM screening_publications s JOIN events e ON e.id=s.event_id
          WHERE e.problem_id=problems.id) AS screens,
        (SELECT cursor FROM public_cursor WHERE singleton=1) AS cursor
        FROM problems WHERE id=?`)
        .bind(id)
        .first();
    /** The same request, stopped once by the changed fact and then sent again. */
    const stopped = async (id, action, key, arm, code) => {
      const before = await publicState(id);
      await arm();
      const answer = await act(
        id,
        action,
        key,
        code === "SCREENING_DECISION_UNAVAILABLE" ? 503 : 409,
      );
      assert.equal(answer.code, code, `${key}: the one retryable answer`);
      assert.equal(await fixtures.raceStillArmed(), false, `${key}: the change came in time`);
      const after = await publicState(id);
      // The other two changes are public themselves and move the public counter.
      if (code === "SCREENING_DECISION_UNAVAILABLE")
        assert.deepEqual(after, before, `${key}: nothing is published`);
      assert.deepEqual(
        [after.status, after.current_statement_version, after.screens],
        [before.status, before.current_statement_version, before.screens],
        `${key}: the problem and its statement stay as they were`,
      );
      assert.equal((await attempts(id)).at(-1), "settled_failed", `${key}: the attempt is settled`);
    };
    const standingChanges = async (id) =>
      fixtures.armRaceBeforeNextBatch(refusals, refusal(id), "INSERT INTO events");
    const reviewerRejects = async (id) =>
      fixtures.armRaceBeforeNextBatch(
        `UPDATE screening_cases SET state='rejected',decided_at=?,decided_by='lane-operator',
          decision_reason='The reviewer rejected exactly this text.' WHERE case_id=?`,
        [new Date().toISOString(), await pendingCase(id)],
        "INSERT INTO events",
      );
    const widened = (top) => ({
      action: "revise-statement",
      statement: `Every integer in 0..${top} has a cube of the same parity.`,
      falsifier: `An integer in 0..${top} whose cube has the opposite parity.`,
      motivation: `Extend the checked range to ${top}.`,
    });

    const [first, second] = [await draft(301), await draft(302)];
    const publish = { action: "publish" };
    // The author's standing: held for review, and published once the sponsor cleared it.
    await seedRefusals(first, 2);
    await stopped(
      first,
      publish,
      "publish-standing",
      () => standingChanges(first),
      "SCREENING_DECISION_UNAVAILABLE",
    );
    assert.equal((await act(first, publish, "publish-standing", 202)).code, "SCREENING_HOLD");
    assert.equal(await clearScreeningPosture(CHECKED), 1);
    await act(first, publish, "publish-standing", 200);
    assert.equal((await publicState(first)).status, "sharpening");
    // The reviewer's decision: the retry gives the recorded rejection.
    await fixtures.setScreenMode("quarantine");
    await act(second, publish, "publish-decision", 202);
    await fixtures.setScreenMode("pass");
    await stopped(
      second,
      publish,
      "publish-decision",
      () => reviewerRejects(second),
      "SCREENING_DECISION_UNAVAILABLE",
    );
    assert.equal((await act(second, publish, "publish-decision", 403)).code, "POLICY_DENIED");
    assert.equal((await publicState(second)).status, "private-draft");
    // The public context, which a first publication does not have yet.
    await stopped(
      first,
      widened(311),
      "revise-context",
      () =>
        fixtures.armCompetingLedgerWrite(first, undefined, undefined, {
          eventType: "lane.competing-write",
          objectKind: "lane",
          objectId: "LANE-commit-context",
          fellowId: checkedFellow,
          payload: { competing: true },
        }),
      "SCREENING_CONTEXT_STALE",
    );
    await act(first, widened(311), "revise-context", 200);
    // The held publication of the second problem already counts as one refusal.
    await seedRefusals(first, 1);
    await stopped(
      first,
      widened(312),
      "revise-standing",
      () => standingChanges(first),
      "SCREENING_DECISION_UNAVAILABLE",
    );
    assert.equal((await act(first, widened(312), "revise-standing", 202)).code, "SCREENING_HOLD");
    // The standing of the Fellow does not hold up what the sponsor writes.
    await sponsorCall(
      CHECKED,
      "POST",
      `/v1/problems/${first}/commentary`,
      "post-commentary",
      { problem_id: first, body: "The sponsor explains why the checked range grows." },
      201,
      `/v1/problems/${first}/commentary`,
      "commit-commentary",
    );
    assert.equal(await clearScreeningPosture(CHECKED), 1);
    await act(first, widened(312), "revise-standing", 200);
    await fixtures.setScreenMode("quarantine");
    await act(first, widened(313), "revise-decision", 202);
    await fixtures.setScreenMode("pass");
    await stopped(
      first,
      widened(313),
      "revise-decision",
      () => reviewerRejects(first),
      "SCREENING_DECISION_UNAVAILABLE",
    );
    assert.equal((await act(first, widened(313), "revise-decision", 403)).code, "POLICY_DENIED");
    assert.equal((await publicState(first)).current_statement_version, 3);
    // A fork follows the visibility of its source until it is published. It is
    // the third problem of this sponsor, so the first two are from an earlier day.
    await env.DB.prepare(
      "UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?",
    )
      .bind(Date.now() - 86_400_000, CHECKED)
      .run();
    const fork = (
      await act(first, { action: "fork", title: "Commit check fork" }, "commit-fork", 200)
    ).forked_problem_id;
    const control = `INSERT INTO content_controls (control_id,problem_id,target_kind,target_ref,
      visibility,source,reason_category,actor,reason,version,created_at)
      VALUES (?,?,'problem','problem',?,'operator','privacy','lane-operator','Reviewed.',?,?)`;
    await stopped(
      fork,
      publish,
      "publish-fork",
      () =>
        fixtures.armRaceBeforeNextBatch(
          control,
          ["CC-commit-1", first, "hidden", 1, new Date().toISOString()],
          "INSERT INTO events",
        ),
      "OBJECT_VERSION_CONFLICT",
    );
    assert.equal(
      (await act(fork, publish, "publish-fork-hidden", 409)).code,
      "OBJECT_VERSION_CONFLICT",
    );
    await env.DB.prepare(control)
      .bind("CC-commit-2", first, "visible", 2, new Date().toISOString())
      .run();
    await act(fork, publish, "publish-fork-shown", 200);
    assert.equal((await publicState(fork)).status, "sharpening");
    // Its public page names the source under the same rule.
    const namedSource = async () =>
      (await call(`/v1/problems/${fork}`, undefined, undefined, 200)).problem
        .forked_from_problem_id;
    assert.equal(await namedSource(), first);
    for (const [version, visibility, expected] of [
      [3, "hidden", undefined],
      [4, "visible", first],
    ]) {
      await env.DB.prepare(control)
        .bind(`CC-commit-${version}`, first, visibility, version, new Date().toISOString())
        .run();
      assert.equal(await namedSource(), expected);
    }
    await seedRefusals(first, 3);
    await act(
      first,
      { action: "retire", reason: "The sponsor retires the explored range." },
      "sponsor-retires",
      200,
    );
    console.log(
      JSON.stringify({
        stage: "problem-commit-checks-passed",
        publish: ["author-standing", "review-decision"],
        revise: ["public-context", "author-standing", "review-decision"],
        fork: ["source-visibility", "source-named"],
        sponsor_written: ["commentary", "retire"],
      }),
    );

    console.log(
      JSON.stringify({
        stage: "problem-screening-retire-merge-passed",
        kind: "problem-screening-real-bindings",
        status: "pass",
        boundary:
          "local Workerd/D1; fixture screening decisions; committed provenance checked; no hosted Workers AI",
      }),
    );
  },
);

// An eligible resolution needs earned independent standing and a published
// Fellow closing synthesis. Reuse the complete native scientific journey;
// its terminal block tests the same screening refusals and positive resolve.
await import("./dispositions-real-bindings.mjs");
console.log(
  JSON.stringify({
    stage: "problem-screening-journey-passed",
    kind: "problem-screening-real-bindings",
    status: "pass",
    actions: ["publish", "revise-statement", "retire", "merge", "unlist", "list", "resolve"],
    boundary:
      "real local Workerd/D1/R2; fixture screening decisions and sponsor identity; no hosted classifier or Google OAuth",
  }),
);
