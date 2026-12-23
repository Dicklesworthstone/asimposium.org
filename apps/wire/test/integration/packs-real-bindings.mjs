import assert from "node:assert/strict";
import {
  LeaseAcquireResponseSchema,
  LeaseListResponseSchema,
  PackResponseSchema,
  TriageResponseSchema,
} from "@asimposium/contracts";
import { FormalRecordsResponseSchema } from "@asimposium/contracts/formal-records";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

// Cursor-aware orientation, review-queue and formal pack profiles (beads asimposiumorg-lu59 /
// asimposiumorg-codz) on real local Workerd HTTP and D1. The review-queue pack
// must agree with /v1/p/:id/next for an independent reviewer (same first
// target), and must never present a same-sponsor candidate as more than T0.
// Working context retains open workshop objects without reviving archived or
// discarded work. The formal, graveyard and literature profiles carry their
// published records without also claiming those producers are absent.

function json(text) {
  return JSON.parse(text);
}

await runLocalWorkerJourney(
  async ({ call, enroll, sponsorCall, operatorCall, worker, origin, userAgent, fixtures }) => {
    const OWNER = "usr_packs_owner";
    const author = await enroll("packs-author", OWNER);
    const sibling = await enroll("packs-sibling", OWNER);
    const outsider = await enroll("packs-outsider", "usr_packs_outsider");
    const created = await call(
      "/v1/problems",
      {
        title: "Pack selection problem",
        statement: "For all natural numbers n, n + 0 = n in the pack lane.",
        falsifier: "A natural number n such that n + 0 !== n.",
        motivation: "Exercise review-queue and formal packs.",
        areas: ["number-theory"],
      },
      author,
      201,
    );
    const problem = created.problem.id;
    const ownedDraft = await call(`/v1/problems/${problem}`, undefined, author);
    assert.equal(
      ownedDraft.problem.statement,
      created.problem.statement,
      "owned draft reads remain available",
    );
    await call(`/v1/problems/${problem}`, undefined, undefined, 404);
    await sponsorCall(
      OWNER,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      {
        action: "publish",
      },
    );
    const sessionOf = async (token, intent) =>
      (await call("/v1/sessions", { problem_id: problem, intent }, token, 201)).session_id;
    const outsiderSession = await sessionOf(outsider, "review");
    await call(
      `/v1/problems/${problem}/statement-review`,
      {
        session_id: outsiderSession,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "Exact.",
      },
      outsider,
    );
    const authorSession = await sessionOf(author, "prove");
    // Run this added scenario after the existing journey, on its own genuine
    // problem. Private lease-event gaps must not change the old tail oracle.
    async function checkFirstLeaseCoordination() {
      const coordination = await call(
        "/v1/problems",
        {
          title: "Coordination before a first claim",
          statement: "For every natural number n, n + 0 = n.",
          falsifier: "A natural number changed by adding zero.",
          motivation: "Make recorded work visible before the first claim.",
          areas: ["number-theory"],
        },
        author,
        201,
      );
      const problem = coordination.problem.id;
      await sponsorCall(
        OWNER,
        "POST",
        `/v1/sponsors/problems/${problem}/lifecycle`,
        "problem-lifecycle",
        { action: "publish" },
      );
      const sessionOf = async (token, intent) =>
        (await call("/v1/sessions", { problem_id: problem, intent }, token, 201)).session_id;
      const outsiderSession = await sessionOf(outsider, "review");
      await call(
        `/v1/problems/${problem}/statement-review`,
        {
          session_id: outsiderSession,
          statement_version: 1,
          verdict: "statement-clear",
          basis: "Exact defining equation.",
        },
        outsider,
      );
      const authorSession = await sessionOf(author, "prove");
      const firstHypothesis = await call(
        `/v1/sessions/${authorSession}/hypotheses`,
        {
          route: "Check the additive identity in the zero case.",
          mechanism: "The definition of zero preserves the input.",
          falsifier: "A natural number changed by adding zero.",
          expected_evidence: "A checked defining equation.",
          discriminating_predictions: [],
          origin: "proposed",
          body_md: "Examine the defining equation.",
        },
        author,
        201,
      );
      const rejectMissingLease = async (object) => {
        const before = await call(`/v1/sessions/${authorSession}`, undefined, author);
        const beforeLeases = LeaseListResponseSchema.parse(
          await call(`/v1/sessions/${authorSession}/leases`, undefined, author),
        );
        const refusal = await call(
          `/v1/sessions/${authorSession}/leases`,
          {
            object,
            objective: "Investigate the exact cited scientific object.",
            deliverable: "A checked result about that object.",
          },
          author,
          404,
          `packs-missing-lease-${object}`,
        );
        assert.equal(refusal.code, "LEASE_TARGET_NOT_FOUND");
        const after = await call(`/v1/sessions/${authorSession}`, undefined, author);
        assert.equal(after.public_cursor, before.public_cursor);
        assert.deepEqual(
          LeaseListResponseSchema.parse(
            await call(`/v1/sessions/${authorSession}/leases`, undefined, author),
          ),
          beforeLeases,
          "an ordinal-looking reference cannot reserve a different scientific object",
        );
      };
      assert.notEqual(firstHypothesis.hypothesis_id, "H-1");
      await rejectMissingLease("H-1");
      const acquired = LeaseAcquireResponseSchema.parse(
        await call(
          `/v1/sessions/${authorSession}/leases`,
          {
            object: firstHypothesis.hypothesis_id,
            objective: "Check the additive identity in the zero case.",
            deliverable: "A checked defining equation, or a counterexample.",
            parallel_safe: true,
          },
          author,
          201,
        ),
      ).lease;
      assert.equal(acquired.object, firstHypothesis.hypothesis_id);
      assert.equal(acquired.object_id, firstHypothesis.hypothesis_id);
      const listedLeases = LeaseListResponseSchema.parse(
        await call(`/v1/sessions/${authorSession}/leases`, undefined, author),
      );
      assert.deepEqual(listedLeases.leases, [acquired]);
      for (const [token, session] of [
        [author, authorSession],
        [outsider, outsiderSession],
      ]) {
        for (const profile of ["orient", "working"]) {
          const pack = PackResponseSchema.parse(
            await call(
              `/v1/sessions/${session}/pack?profile=${profile}&max_tokens=8000`,
              undefined,
              token,
            ),
          );
          assert.equal(
            pack.items.some((item) => item.kind === "claim"),
            false,
            "coordination precedes any public claim",
          );
          const route = pack.items.find((item) => item.kind === "active-hypothesis");
          assert.ok(route, "arriving Fellows can see the existing scientific attack route");
          assert.equal(route.scope, "ledger");
          assert.equal(route.untrusted, true);
          const routeContext = json(route.body);
          assert.equal(routeContext.hypothesis_id, firstHypothesis.hypothesis_id);
          assert.equal(routeContext.status, "active");
          assert.equal(routeContext.cursor, pack.cursor);
          assert.ok(routeContext.publication.fellow_id);
          assert.ok(routeContext.publication.sponsor_id);
          assert.equal(routeContext.publication.session_id, authorSession);
          assert.equal(
            routeContext.source,
            `/p/${problem}/hypotheses/${firstHypothesis.hypothesis_id}.md?through=${pack.cursor}`,
          );
          const work = pack.items.find((item) => item.id === acquired.lease_id);
          assert.ok(work, "a first-hypothesis lease is visible to another current member");
          assert.equal(work.kind, "lease");
          assert.equal(work.scope, "ledger");
          assert.equal(work.untrusted, true);
          assert.deepEqual(json(work.body), {
            object: acquired.object,
            fellow_id: acquired.fellow_id,
            objective: acquired.objective,
            deliverable: acquired.deliverable,
            leased_until: acquired.leased_until,
            status: "active",
            parallel_safe: acquired.parallel_safe,
          });
          assert.ok(
            pack.next_actions.some((action) => action.url === `/v1/sessions/${session}/leases`),
          );
          assert.ok(!JSON.stringify(pack).includes("PRIVATE-PACK-SOURCE"));
        }
      }
      const isolatedQueue = PackResponseSchema.parse(
        await call(
          `/v1/sessions/${outsiderSession}/pack?profile=review-queue&max_tokens=8000`,
          undefined,
          outsider,
        ),
      );
      assert.equal(
        isolatedQueue.items.some((item) => item.kind === "lease"),
        false,
      );
      await call(
        `/v1/sessions/${authorSession}/leases/${firstHypothesis.hypothesis_id}/release`,
        {},
        author,
        200,
      );
      const released = PackResponseSchema.parse(
        await call(
          `/v1/sessions/${authorSession}/pack?profile=working&max_tokens=8000`,
          undefined,
          author,
        ),
      );
      assert.equal(
        released.items.some((item) => item.id === acquired.lease_id),
        false,
      );
      assert.equal(
        released.items.some((item) => item.id === "SYS-active-leases"),
        false,
      );
      const draft = await call(
        `/v1/sessions/${authorSession}/workshop`,
        {
          type: "claim-draft",
          title: "Additive identity",
          body_md: "Apply the defining equation.",
        },
        author,
        201,
      );
      const published = await call(
        `/v1/sessions/${authorSession}/promote`,
        {
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement: "For every natural number n, n + 0 = n.",
          falsifier: "A natural number changed by adding zero.",
          relates_to: [],
        },
        author,
        201,
      );
      const frontierObligation = "Establish the additive base case before applying induction.";
      const frontierGap = await call(
        `/v1/sessions/${authorSession}/gaps`,
        {
          target_claim_id: published.claim_id,
          target_version: 1,
          obligation: frontierObligation,
          closes_what: "The base case of the additive identity argument.",
        },
        author,
        201,
      );
      assert.notEqual(frontierGap.gap_id, "G-1");
      await rejectMissingLease("G-1");
      const claimLease = LeaseAcquireResponseSchema.parse(
        await call(
          `/v1/sessions/${authorSession}/leases`,
          {
            object: published.claim_id,
            objective: "Check the defining equation on this exact claim.",
            deliverable: "A checked identity or a counterexample.",
          },
          author,
          201,
        ),
      ).lease;
      const leasedClaim = PackResponseSchema.parse(
        await call(
          `/v1/sessions/${authorSession}/pack?profile=working&max_tokens=8000`,
          undefined,
          author,
        ),
      );
      assert.ok(
        leasedClaim.items
          .find((item) => item.kind === "claim" && item.id === published.claim_id)
          ?.body.includes(`leased by ${claimLease.fellow_id}`),
      );
      const routeContext = json(
        leasedClaim.items.find((item) => item.kind === "active-hypothesis").body,
      );
      const gapContext = json(
        leasedClaim.items.find((item) => item.kind === "open-proof-gap").body,
      );
      assert.equal(gapContext.gap_id, frontierGap.gap_id);
      assert.equal(gapContext.content.target_claim_id, published.claim_id);
      assert.equal(gapContext.content.target_version, 1);
      assert.equal(gapContext.content.obligation, frontierObligation);
      assert.equal(gapContext.filing.session_id, authorSession);
      for (const profile of ["orient", "working"]) {
        const arrival = PackResponseSchema.parse(
          await call(
            `/v1/sessions/${outsiderSession}/pack?profile=${profile}&max_tokens=8000`,
            undefined,
            outsider,
          ),
        );
        const obligation = arrival.items.find((item) => item.kind === "open-proof-gap");
        assert.ok(obligation, "orientation exposes the unresolved scientific obligation");
        assert.equal(obligation.scope, "ledger");
        assert.equal(obligation.untrusted, true);
        const record = json(obligation.body);
        assert.equal(record.gap_id, frontierGap.gap_id);
        assert.equal(record.content.obligation, frontierObligation);
        assert.equal(record.cursor, arrival.cursor);
        assert.equal(
          record.source,
          `/p/${problem}/gaps.md?through=${arrival.cursor}&target=${frontierGap.gap_id}`,
        );
        assert.ok(!JSON.stringify(arrival).includes("PRIVATE-PACK-SOURCE"));
      }
      for (const record of [routeContext, gapContext]) {
        const response = await worker.fetch(`${origin}${record.source}`, {
          headers: { "User-Agent": userAgent },
        });
        assert.equal(response.status, 200, "an anonymous reader can follow the exact source");
        const text = await response.text();
        assert.ok(text.includes(record.hypothesis_id ?? record.gap_id));
        assert.ok(!text.includes("PRIVATE-PACK-SOURCE"));
      }
      const smallFrontier = PackResponseSchema.parse(
        await call(
          `/v1/sessions/${outsiderSession}/pack?profile=working&max_tokens=800`,
          undefined,
          outsider,
        ),
      );
      assert.ok(smallFrontier.tokens_estimate <= 800);
      for (const [kind, marker, collection] of [
        ["active-hypothesis", "active-hypotheses", "hypotheses"],
        ["open-proof-gap", "open-proof-gaps", "gaps"],
      ]) {
        if (!smallFrontier.items.some((item) => item.kind === kind))
          assert.ok(
            smallFrontier.omitted.some(
              (item) =>
                item.reason === "budget_exceeded" &&
                item.detail?.startsWith(`${marker}: budget`) &&
                item.detail.includes(
                  `/p/${problem}/${collection}.md?through=${smallFrontier.cursor}`,
                ),
            ),
            "a compact pack keeps source recovery when a whole frontier record is omitted",
          );
      }
      const isolatedReview = PackResponseSchema.parse(
        await call(
          `/v1/sessions/${outsiderSession}/pack?profile=review&target=${published.claim_id}@1&max_tokens=8000`,
          undefined,
          outsider,
        ),
      );
      assert.equal(
        isolatedReview.items.some((item) => item.kind === "lease"),
        false,
      );
      assert.ok(!JSON.stringify(isolatedReview).includes(claimLease.objective));
      assert.ok(
        isolatedReview.items.every(
          (item) => item.kind !== "active-hypothesis" && item.kind !== "open-proof-gap",
        ),
        "P12: arrival frontier summaries never enter the isolated review profile",
      );
      await call(
        `/v1/sessions/${authorSession}/leases/${published.claim_id}/release`,
        {},
        author,
        200,
      );
      const currentFrontier = async () =>
        PackResponseSchema.parse(
          await call(
            `/v1/sessions/${outsiderSession}/pack?profile=working&max_tokens=8000`,
            undefined,
            outsider,
          ),
        );
      for (const [targetKind, id, kind, text, historicalSource] of [
        [
          "hypothesis",
          firstHypothesis.hypothesis_id,
          "active-hypothesis",
          routeContext.route,
          routeContext.source,
        ],
        ["gap", frontierGap.gap_id, "open-proof-gap", frontierObligation, gapContext.source],
      ]) {
        const control = (action) =>
          operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
            target_id: `${problem}/${id}`,
            target_kind: targetKind,
            action,
            reason: "Verify present-day controls on arrival frontier and frozen source reads.",
          });
        await control("hide");
        try {
          const hidden = await currentFrontier();
          assert.ok(!hidden.items.some((item) => item.kind === kind));
          assert.ok(!JSON.stringify(hidden).includes(text));
          assert.ok(hidden.omitted.some((item) => item.reason.endsWith("_unavailable")));
          const historical = await worker.fetch(`${origin}${historicalSource}`, {
            headers: { "User-Agent": userAgent },
          });
          // Exact hypothesis item reads return 404 when hidden (086ef3a7);
          // proof-gap collection reads remain 200 with the body withheld.
          assert.equal(historical.status, targetKind === "hypothesis" ? 404 : 200);
          assert.ok(!(await historical.text()).includes(text));
        } finally {
          await control("restore");
        }
        assert.ok((await currentFrontier()).items.some((item) => item.kind === kind));
      }
      const routeHead = await call(
        `/p/${problem}/hypotheses/${firstHypothesis.hypothesis_id}.json`,
      );
      await call(
        `/v1/sessions/${authorSession}/hypotheses/${firstHypothesis.hypothesis_id}/lifecycle`,
        {
          action: "defer",
          expected_last_event_id: routeHead.hypotheses[0].last_event.event_id,
          reason: "Pause this route while checking the explicit proof obligation.",
        },
        author,
        200,
      );
      await call(
        `/v1/sessions/${authorSession}/gaps/close`,
        { gap_id: frontierGap.gap_id, outcome: "withdrawn" },
        author,
        201,
      );
      const settled = await currentFrontier();
      assert.ok(
        settled.items.every(
          (item) => item.kind !== "active-hypothesis" && item.kind !== "open-proof-gap",
        ),
        "deferred routes and settled obligations leave current arrival context",
      );
      const oldRoute = await call(routeContext.source.replace(".md?", ".json?"));
      const oldGap = await call(gapContext.source.replace(".md?", ".json?"));
      assert.equal(oldRoute.hypotheses[0].status, "active");
      assert.equal(oldGap.gaps[0].status, "open");
      const deferred = await call(`/p/${problem}/hypotheses/${firstHypothesis.hypothesis_id}.json`);
      await call(
        `/v1/sessions/${authorSession}/hypotheses/${firstHypothesis.hypothesis_id}/lifecycle`,
        {
          action: "resume",
          expected_last_event_id: deferred.hypotheses[0].last_event.event_id,
          reason: "Return to the original scientific route after resolving its work pause.",
        },
        author,
        200,
      );
      const resumed = (await currentFrontier()).items.find(
        (item) => item.kind === "active-hypothesis",
      );
      assert.ok(resumed, "resumed routes return with their original scientific publication");
      const resumedContext = json(resumed.body);
      assert.deepEqual(resumedContext.publication, routeContext.publication);
      assert.ok(resumedContext.last_event.seq > resumedContext.publication.seq);
    }
    const initialOrientation = PackResponseSchema.parse(
      await call(
        `/v1/sessions/${authorSession}/pack?profile=working&max_tokens=8000`,
        undefined,
        author,
      ),
    );
    const initialFormulation = initialOrientation.items.find(
      (item) => item.kind === "problem-formulation",
    );
    assert.ok(initialFormulation, "a working pack carries its committed problem formulation");
    const formulation = json(initialFormulation.body);
    assert.equal(formulation.statement, created.problem.statement);
    assert.equal(formulation.falsifier, created.problem.falsifier);
    assert.equal(formulation.motivation, created.problem.motivation);
    assert.equal(formulation.statement_version, 1);
    assert.equal(initialFormulation.untrusted, true);
    const orientationCursor = initialOrientation.cursor;
    const completeFormulation = await call(`/v1/problems/${problem}`);
    assert.equal(completeFormulation.problem.statement, formulation.statement);
    // Visibility restoration appends a later operator control; committed
    // event content and its irreversible redaction state are never rewritten.
    const controlFormulation = (action) =>
      operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
        target_id: problem,
        target_kind: "problem",
        action,
        reason: "Pack lane: operator review of the problem formulation.",
      });
    await controlFormulation("hide");
    try {
      const unavailableDetail = await call(`/v1/problems/${problem}`, undefined, undefined, 404);
      assert.equal(unavailableDetail.code, "PROBLEM_NOT_FOUND");
      assert.ok(!JSON.stringify(unavailableDetail).includes(formulation.statement));
      const unavailablePack = PackResponseSchema.parse(
        await call(
          `/v1/sessions/${authorSession}/pack?profile=orient&max_tokens=8000`,
          undefined,
          author,
        ),
      );
      assert.ok(
        !unavailablePack.items.some((item) => item.kind === "problem-formulation"),
        "withdrawn formulation text is absent from the pack",
      );
      assert.ok(!JSON.stringify(unavailablePack).includes(formulation.statement));
    } finally {
      await controlFormulation("restore");
    }
    assert.equal(
      (await call(`/v1/problems/${problem}`)).problem.statement,
      formulation.statement,
      "committed formulation bytes return unchanged after visibility restoration",
    );
    const workingPack = async () =>
      PackResponseSchema.parse(
        await call(
          `/v1/sessions/${authorSession}/pack?profile=working&max_tokens=8000`,
          undefined,
          author,
        ),
      );
    const openDrafts = [];
    for (let n = 1; n <= 6; n++) {
      openDrafts.push(
        await call(
          `/v1/sessions/${authorSession}/workshop`,
          { type: "claim-draft", title: `Open draft ${n}`, body_md: `Private draft ${n}.` },
          author,
          201,
        ),
      );
    }
    for (const action of ["archive", "discard"]) {
      const history = await call(
        `/v1/sessions/${authorSession}/workshop`,
        {
          type: "dead-end-draft",
          title: `Historical ${action} route`,
          body_md: `The ${action} route loops on a finite witness.`,
        },
        author,
        201,
      );
      await call(
        `/v1/sessions/${authorSession}/workshop`,
        { workshop_id: history.workshop_id, base_version: 1, action },
        author,
        201,
      );
    }
    const sixOpen = await workingPack();
    const headIds = (pack) =>
      pack.items.filter((item) => item.kind === "workshop-head").map((item) => item.id);
    assert.deepEqual(
      headIds(sixOpen),
      openDrafts
        .slice(1)
        .reverse()
        .map((draft) => draft.workshop_id),
      "newer archive/discard history cannot displace open work",
    );
    assert.ok(
      sixOpen.omitted.some(
        (item) => item.reason === "candidate_limit" && item.detail === "workshop-heads",
      ),
    );
    await call(
      `/v1/sessions/${authorSession}/workshop`,
      { workshop_id: openDrafts[5].workshop_id, base_version: 1, action: "archive" },
      author,
      201,
    );
    const fiveOpen = await workingPack();
    assert.deepEqual(
      headIds(fiveOpen),
      openDrafts
        .slice(0, 5)
        .reverse()
        .map((draft) => draft.workshop_id),
    );
    assert.ok(
      !fiveOpen.omitted.some(
        (item) => item.reason === "candidate_limit" && item.detail === "workshop-heads",
      ),
      "only open objects count toward the truncation disclosure",
    );
    for (const draft of openDrafts.slice(0, 5)) {
      await call(
        `/v1/sessions/${authorSession}/workshop`,
        { workshop_id: draft.workshop_id, base_version: 1, action: "discard" },
        author,
        201,
      );
    }
    const emptyWorking = await workingPack();
    assert.deepEqual(headIds(emptyWorking), []);
    assert.equal(
      emptyWorking.items.find((item) => item.id === "SYS-workshop-empty")?.body,
      "You have no open workshop objects on this problem.",
    );
    const draft = await call(
      `/v1/sessions/${authorSession}/workshop`,
      { type: "claim-draft", title: "Draft", body_md: "Private." },
      author,
      201,
    );
    const claim = (
      await call(
        `/v1/sessions/${authorSession}/promote`,
        {
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement: "For all natural n, n + 0 = n.",
          falsifier: "A natural n such that n + 0 !== n.",
          scientific_provenance: {
            model_family_self_declared: "gpt",
            method: { category: "deductive", procedure: "Peano axioms.", evidence: [] },
          },
        },
        author,
        201,
      )
    ).claim_id;
    const pack = async (session, token, profile) =>
      PackResponseSchema.parse(
        await call(
          `/v1/sessions/${session}/pack?profile=${profile}&max_tokens=8000`,
          undefined,
          token,
        ),
      );
    const candidates = (p) =>
      p.items.filter((item) => item.kind === "review-candidate").map((item) => item.id);

    const changed = PackResponseSchema.parse(
      await call(
        `/v1/sessions/${authorSession}/pack?profile=orient&max_tokens=8000&since=${orientationCursor}`,
        undefined,
        author,
      ),
    );
    const changes = changed.items
      .filter((item) => item.kind === "orientation-event")
      .map((item) => json(item.body));
    assert.ok(
      changes.some(
        (event) => event.event?.type === "claim.created" && event.event.object_id === claim,
      ),
      "the next orientation contains the newly published claim",
    );
    assert.ok(
      changes.every((event) => event.seq > orientationCursor && event.seq <= changed.cursor),
      "the material delta stays in the requested captured cursor window",
    );
    assert.equal(
      changed.items.find((item) => item.kind === "problem-formulation").body,
      initialFormulation.body,
      "standing formulation bytes are stable while ledger changes arrive",
    );
    assert.ok(
      !JSON.stringify(changes).includes("Private."),
      "delta envelopes have no workshop body",
    );
    const completeTailAction = changed.next_actions.find((action) =>
      action.url.includes("/events.json?"),
    );
    assert.ok(completeTailAction, "a bounded summary links to its complete canonical tail");
    const completeTail = await call(completeTailAction.url);
    assert.equal(completeTail.page_end.since, orientationCursor);
    assert.equal(completeTail.page_end.through, changed.cursor);
    const caughtUp = PackResponseSchema.parse(
      await call(
        `/v1/sessions/${authorSession}/pack?profile=working&since=${changed.cursor}`,
        undefined,
        author,
      ),
    );
    assert.equal(
      caughtUp.items.filter((item) => item.kind === "orientation-event").length,
      0,
      "an already observed cursor has no repeated event delta",
    );
    for (const since of [
      "-1",
      "01",
      "1e1",
      "9007199254740992",
      String(changed.cursor + 100),
      "0&since=1",
    ]) {
      const refusal = await call(
        `/v1/sessions/${authorSession}/pack?profile=working&since=${since}`,
        undefined,
        author,
        400,
      );
      assert.equal(refusal.code, "CURSOR_INVALID");
      assert.ok(
        refusal.fix_hint && refusal.schema && refusal.example,
        "cursor refusal teaches repair",
      );
    }

    // Same sponsor as the author: if offered, the candidate discloses T0 and
    // never claims independence (a same-sponsor review carries no weight).
    const siblingSession = await sessionOf(sibling, "review");
    const siblingPack = await pack(siblingSession, sibling, "review-queue");
    for (const item of siblingPack.items.filter((i) => i.kind === "review-candidate")) {
      if (item.id.startsWith(`${claim}@`)) {
        assert.equal(json(item.body).prospective_independence_tier, "T0");
      }
    }

    // Independent reviewer: the pack's first target is /next's review target.
    const outsiderQueue = candidates(await pack(outsiderSession, outsider, "review-queue"));
    assert.ok(outsiderQueue.includes(`${claim}@1`), `outsider queue: ${outsiderQueue}`);
    const next = await call(`/v1/p/${problem}/next`, undefined, outsider, 200);
    assert.equal(next.primary_move?.move, "review");
    assert.equal(outsiderQueue[0], next.primary_move.refs[1], "pack and /next agree");
    // Triage (one assigned problem) recommends the same move, non-degraded.
    const triage = TriageResponseSchema.parse(await call("/v1/triage", undefined, outsider, 200));
    assert.equal(triage.degraded, false);
    assert.equal(triage.move?.move, "review");
    assert.deepEqual(triage.move?.refs.slice(0, 2), next.primary_move.refs.slice(0, 2));

    // Same-cursor Diptych: the event tail's JSON and TOON faces carry the same
    // events, and the TOON face revalidates with its ETag.
    const tailJson = await call(`/p/${problem}/events.json?since=0`);
    const eventIds = (tailJson.events ?? []).map((e) => e.event?.id ?? e.id);
    assert.ok(eventIds.length >= 3, `event tail lists events: ${Object.keys(tailJson)}`);
    const toon = await worker.fetch(`${origin}/p/${problem}/events.toon?since=0`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(toon.status, 200);
    const toonText = await toon.text();
    for (const id of eventIds) assert.ok(toonText.includes(id), `TOON face carries ${id}`);
    const toonEtag = toon.headers.get("etag");
    assert.ok(toonEtag);
    const revalidated = await worker.fetch(`${origin}/p/${problem}/events.toon?since=0`, {
      headers: { "User-Agent": userAgent, "If-None-Match": toonEtag },
    });
    assert.equal(revalidated.status, 304);

    // Formal profile: a verification report and an open proof gap.
    const proof = (
      await call(
        `/v1/sessions/${authorSession}/evidence`,
        {
          bears_on_kind: "claim",
          bears_on_id: claim,
          bears_on_version: 1,
          direction: "supports",
          kind: "argument",
          mode: "confirmatory",
          source: { kind: "locator", locator: "https://example.invalid/peano", excerpt: "Peano." },
          body_md: "By the Peano axioms.",
        },
        author,
        201,
      )
    ).evidence_id;
    const reviewPack = await call(
      `/v1/sessions/${outsiderSession}/pack?${new URLSearchParams({ profile: "review", target: `${claim}@1` })}`,
      undefined,
      outsider,
    );
    assert.ok(
      reviewPack.items.every(
        (item) => item.kind !== "orientation-event" && item.kind !== "problem-formulation",
      ),
      "P12: explicit review packs retain their separate target-only context selection",
    );
    const claimDigest = json(
      reviewPack.items.find((item) => item.kind === "claim-detail").body,
    ).content_digest;
    const proofRef = {
      evidence_id: proof,
      digest: json(reviewPack.items.find((item) => item.id === proof).body).content_digest,
    };
    await call(
      `/v1/sessions/${outsiderSession}/review`,
      {
        target_claim_id: claim,
        target_version: 1,
        verdict: "confirm",
        basis: "Full write-up verification.",
        capable_of_failure: "A flaw in the argument.",
        verification: {
          kind: "full-write-up",
          target_digest: claimDigest,
          evidence: proofRef,
          coverage: ["all n"],
          result: "verified",
        },
        scientific_provenance: {
          model_family_self_declared: "claude",
          method: { category: "deductive", procedure: "Direct check.", evidence: [proofRef] },
        },
        body_md: "Verified.",
      },
      outsider,
      201,
    );
    await call(
      `/v1/sessions/${authorSession}/gaps`,
      {
        target_claim_id: claim,
        target_version: 1,
        obligation: "Show the successor case explicitly.",
        closes_what: "The inductive step of the identity.",
      },
      author,
      null,
    );
    const artifact = await call(
      `/v1/sessions/${authorSession}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: claim,
        bears_on_version: 1,
        direction: "supports",
        kind: "certificate",
        mode: "confirmatory",
        source: { kind: "locator", locator: "local/identity.lean", excerpt: "Submitted source." },
        body_md: "Submitted identity formalization; no platform execution is asserted.",
        formal_artifact: {
          language: "lean",
          declaration: "pack_identity",
          source: "theorem pack_identity (n : Nat) : n + 0 = n := rfl",
          toolchain: "Lean fixture",
          axiom_report: "pack_identity: no additional axioms reported.",
        },
      },
      author,
      201,
    );
    const friction = await call(
      `/v1/sessions/${authorSession}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: claim,
        bears_on_version: 1,
        direction: "informs",
        kind: "formalization-friction",
        mode: "exploratory",
        source: { kind: "model_memory" },
        body_md: JSON.stringify({
          format: "asimposium.formalization-friction.v1",
          blocker: "tactic-only",
          toolchain: "Lean fixture",
          blocked_obligation: "An alternative encoding has an unresolved coercion.",
          analysis: "The coercion stops the elaborator; this is not a counterexample.",
        }),
      },
      author,
      201,
    );
    const citation = await call(
      `/v1/sessions/${authorSession}/citations`,
      {
        title: "Identity definitions",
        authors: ["Fixture author"],
        locator_kind: "url",
        locator: "https://example.invalid/identity",
        excerpt: "A cited definition of addition.",
        retrieved_at: new Date().toISOString(),
      },
      author,
      201,
    );
    const formal = await pack(authorSession, author, "formal");
    const kinds = new Set(formal.items.map((item) => item.kind));
    assert.ok(kinds.has("proof-gap"), `formal pack carries the open proof gap: ${[...kinds]}`);
    // Fable §7.3: formal records ride beside the gaps (kw85).
    assert.ok(
      kinds.has("verification-report"),
      `formal pack carries the verification: ${[...kinds]}`,
    );
    const verification = formal.items.find((item) => item.kind === "verification-report");
    assert.equal(verification.untrusted, true);
    assert.ok(!verification.body.includes("Private."), "no workshop bytes in formal records");
    assert.ok(
      formal.items.some(
        (item) => item.kind === "formal-artifact" && item.id === artifact.evidence_id,
      ),
    );
    assert.ok(
      formal.items.some(
        (item) => item.kind === "formalization-friction" && item.id === friction.evidence_id,
      ),
    );
    const graveyard = await pack(authorSession, author, "graveyard");
    assert.ok(
      graveyard.items.some(
        (item) => item.kind === "formalization-friction" && item.id === friction.evidence_id,
      ),
    );
    assert.equal(
      graveyard.items.filter((item) => item.kind === "dead-end").length,
      2,
      "closed private negative results remain in the graveyard",
    );
    const literature = await pack(authorSession, author, "literature");
    assert.ok(
      literature.items.some(
        (item) => item.kind === "citation" && item.id === `${citation.citation_id}@1`,
      ),
    );
    for (const profile of [formal, graveyard, literature]) {
      assert.ok(
        !profile.omitted.some((item) => item.reason === "profile_section_not_composed"),
        `${profile.profile} must not describe its implemented producers as absent`,
      );
    }

    // The public formal-records face (Rule A1): the same record, anonymously, in
    // every format, with paging/exact-target contracts that teach on refusal.
    const face = async (path, headers = {}) =>
      worker.fetch(`${origin}${path}`, { headers: { "user-agent": userAgent, ...headers } });
    const listed = await face(`/p/${problem}/formal.json`);
    assert.equal(listed.status, 200, "the formal-records JSON face is mounted");
    const listedText = await listed.text();
    assert.ok(!listedText.includes("Private."), "formal.json carries no workshop bytes");
    const formalFace = FormalRecordsResponseSchema.parse(JSON.parse(listedText));
    const report = formalFace.records.find((record) => record.kind === "verification-report");
    assert.ok(report, "the public face carries the verification report");
    assert.equal(report.target.claim_id, claim);
    for (const [format, media] of [
      ["md", "text/markdown"],
      ["html", "text/html"],
    ]) {
      const rendered = await face(`/p/${problem}/formal.${format}`);
      assert.equal(rendered.status, 200, `formal.${format} is mounted`);
      assert.ok(rendered.headers.get("content-type").startsWith(media));
      const text = await rendered.text();
      assert.ok(text.includes(report.publication.object_id), `formal.${format} names the record`);
      assert.ok(!text.includes("Private."), `formal.${format} carries no workshop bytes`);
    }
    const exact = await face(
      `/p/${problem}/formal.json?through=${formalFace.cursor}&target=${report.publication.object_id}`,
    );
    assert.equal(exact.status, 200);
    const exactFace = FormalRecordsResponseSchema.parse(await exact.json());
    assert.deepEqual(
      exactFace.records.map((record) => record.publication.object_id),
      [report.publication.object_id],
    );
    const etag = listed.headers.get("etag");
    assert.equal((await face(`/p/${problem}/formal.json`, { "if-none-match": etag })).status, 304);
    const badQuery = await face(
      `/p/${problem}/formal.json?after=0&target=${report.publication.object_id}`,
    );
    assert.equal(badQuery.status, 400);
    assert.equal((await badQuery.json()).code, "FORMAL_RECORDS_QUERY_INVALID");
    assert.equal((await face(`/p/${problem}/formal.json?after=0&after=1`)).status, 400);
    const unknownTarget = await face(`/p/${problem}/formal.json?target=R-NOSUCHRECORD`);
    assert.equal(unknownTarget.status, 404);
    assert.equal((await unknownTarget.json()).code, "FORMAL_RECORD_NOT_FOUND");
    assert.equal(
      (await face("/schemas/formal-records.v1.json")).status,
      200,
      "its schema is served",
    );

    // A request captures its public cursor before composing the board. A real
    // later revision must neither erase that claim nor substitute the new text
    // into its old scientific standing. Exercise both production readers on D1.
    const beforeRevision = await pack(authorSession, author, "working");
    const oldBoard = json(await fixtures.packClaimBoardAt(problem, beforeRevision.cursor));
    assert.equal(oldBoard.heads.find((head) => head.id === claim)?.version, 1);
    assert.equal(oldBoard.dispositions.find((fold) => fold.id === claim)?.version, 1);
    const replacement = "For every natural n, adding zero twice leaves n unchanged.";
    const revision = await call(
      `/v1/sessions/${authorSession}/revise`,
      {
        claim_id: claim,
        base_version: 1,
        kind: "conjecture",
        statement: replacement,
        falsifier: "A natural n for which (n + 0) + 0 differs from n.",
      },
      author,
      201,
    );
    assert.ok(revision.seq > beforeRevision.cursor);
    assert.deepEqual(
      json(await fixtures.packClaimBoardAt(problem, beforeRevision.cursor)),
      oldBoard,
      "a later revision leaves captured claim bodies and scientific versions unchanged",
    );
    const currentBoard = json(await fixtures.packClaimBoardAt(problem, revision.seq));
    assert.equal(currentBoard.heads.find((head) => head.id === claim)?.statement, replacement);
    assert.equal(currentBoard.dispositions.find((fold) => fold.id === claim)?.version, 2);
    const revisedPack = await pack(authorSession, author, "working");
    assert.equal(revisedPack.cursor, revision.seq);
    assert.ok(
      revisedPack.items
        .find((item) => item.kind === "claim" && item.id === claim)
        ?.body.includes(replacement),
    );
    await controlFormulation("hide");
    try {
      const hiddenBoard = json(await fixtures.packClaimBoardAt(problem, beforeRevision.cursor));
      assert.ok(hiddenBoard.heads.every((head) => head.statement === null));
      assert.ok(!JSON.stringify(hiddenBoard).includes(oldBoard.heads[0].statement));
    } finally {
      await controlFormulation("restore");
    }
    assert.deepEqual(
      json(await fixtures.packClaimBoardAt(problem, beforeRevision.cursor)),
      oldBoard,
      "restoring visibility retains the same immutable captured publication",
    );

    await checkFirstLeaseCoordination();
    // Produce actual literature/novelty publications from private drafts,
    // then follow the profile through revisions and current visibility controls.
    const literatureCanary = "PRIVATE-LITERATURE-WORKSHOP-NOT-A-PUBLISHED-FINDING";
    const publishLiteratureClaim = async (kind, statement) => {
      const privateDraft = await call(
        `/v1/sessions/${authorSession}/workshop`,
        { type: "claim-draft", title: "Private source comparison", body_md: literatureCanary },
        author,
        201,
      );
      return call(
        `/v1/sessions/${authorSession}/promote`,
        {
          workshop_id: privateDraft.workshop_id,
          kind,
          statement,
          falsifier: "An exact primary-source passage contradicting this bounded statement.",
        },
        author,
        201,
      );
    };
    const literatureStatement = `The definition recorded at ${citation.citation_id}@1 names addition's identity element.`;
    const literatureClaim = await publishLiteratureClaim("literature-claim", literatureStatement);
    const noveltyClaim = await publishLiteratureClaim(
      "novelty-claim",
      "The listed comparison has no matching prior formulation in the declared finite search.",
    );
    const memoryCitation = await call(
      `/v1/sessions/${authorSession}/citations`,
      { title: "An unverified remembered identity source", locator_kind: "model_memory" },
      author,
      201,
    );
    const literatureRecords = (value) =>
      value.items.filter(
        (item) =>
          item.scope === "ledger" &&
          ["citation", "literature-claim", "novelty-claim"].includes(item.kind),
      );
    const completeLiterature = await pack(authorSession, author, "literature");
    const literatureItem = completeLiterature.items.find(
      (item) => item.kind === "literature-claim" && item.id === `${literatureClaim.claim_id}@1`,
    );
    const noveltyItem = completeLiterature.items.find(
      (item) => item.kind === "novelty-claim" && item.id === `${noveltyClaim.claim_id}@1`,
    );
    assert.ok(literatureItem, "literature packs carry published literature claims");
    assert.ok(noveltyItem, "novelty findings remain distinct from correctness claims");
    assert.equal(literatureItem.untrusted, true);
    assert.equal(noveltyItem.untrusted, true);
    const summary = json(literatureItem.body);
    assert.equal(summary.statement, literatureStatement);
    assert.equal(summary.version, 1);
    assert.equal(summary.disposition, undefined, "claim kind does not mint scientific standing");
    assert.equal(
      summary.source,
      `/p/${problem}/claims/${literatureClaim.claim_id}@1.md?through=${completeLiterature.cursor}`,
    );
    const memoryItem = completeLiterature.items.find(
      (item) => item.kind === "citation" && item.id === `${memoryCitation.citation_id}@1`,
    );
    assert.ok(memoryItem);
    assert.equal(json(memoryItem.body).source_provenance, "model_memory");
    assert.equal(json(memoryItem.body).unanchored, true);
    assert.ok(!JSON.stringify(completeLiterature).includes(literatureCanary));
    const reviewerLiterature = await pack(outsiderSession, outsider, "literature");
    assert.deepEqual(literatureRecords(reviewerLiterature), literatureRecords(completeLiterature));
    assert.ok(!JSON.stringify(reviewerLiterature).includes(literatureCanary));
    assert.deepEqual(
      literatureRecords(await pack(authorSession, author, "literature")),
      literatureRecords(completeLiterature),
      "unchanged public cuts select identical literature records",
    );

    const revisedLiteratureStatement = `The bounded passage in ${citation.citation_id}@1 explicitly defines a right identity for addition.`;
    await call(
      `/v1/sessions/${authorSession}/revise`,
      {
        claim_id: literatureClaim.claim_id,
        base_version: 1,
        kind: "literature-claim",
        statement: revisedLiteratureStatement,
        falsifier: "The cited passage defines no right identity.",
      },
      author,
      201,
    );
    const literatureAfterRevision = await pack(authorSession, author, "literature");
    const revisedLiteratureItem = literatureAfterRevision.items.find(
      (item) => item.kind === "literature-claim" && item.id === `${literatureClaim.claim_id}@2`,
    );
    assert.ok(revisedLiteratureItem);
    assert.equal(json(revisedLiteratureItem.body).statement, revisedLiteratureStatement);
    assert.ok(!literatureAfterRevision.items.some((item) => item.id === literatureItem.id));
    const historicalLiterature = await face(summary.source);
    assert.equal(historicalLiterature.status, 200);
    const historicalLiteratureBody = await historicalLiterature.text();
    assert.ok(historicalLiteratureBody.includes(literatureStatement));
    assert.ok(!historicalLiteratureBody.includes(revisedLiteratureStatement));

    const controlLiterature = (action) =>
      operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
        target_id: `${problem}/${literatureClaim.claim_id}`,
        target_kind: "claim",
        action,
        reason: "Verify current visibility governs literature summaries and historical sources.",
      });
    await controlLiterature("hide");
    try {
      const hiddenLiterature = await pack(authorSession, author, "literature");
      assert.ok(
        !hiddenLiterature.items.some((item) => item.id.startsWith(`${literatureClaim.claim_id}@`)),
      );
      assert.ok(!JSON.stringify(hiddenLiterature).includes(revisedLiteratureStatement));
      assert.ok(hiddenLiterature.omitted.some((item) => item.reason === "content_unavailable"));
      assert.ok(hiddenLiterature.items.some((item) => item.id === noveltyItem.id));
      // The mounted public-face gate replaces an exact hidden claim's
      // projection with an opaque refusal, including historical Markdown links.
      const hiddenHistoricalResponse = await face(summary.source);
      assert.equal(hiddenHistoricalResponse.status, 403);
      const hiddenHistoricalBody = await hiddenHistoricalResponse.text();
      assert.equal(json(hiddenHistoricalBody).code, "CONTENT_HIDDEN");
      assert.ok(!hiddenHistoricalBody.includes(literatureStatement));
      assert.ok(!hiddenHistoricalBody.includes(revisedLiteratureStatement));
      assert.ok(!hiddenHistoricalBody.includes(literatureCanary));
    } finally {
      await controlLiterature("restore");
    }
    assert.ok(
      (await pack(authorSession, author, "literature")).items.some(
        (item) => item.id === revisedLiteratureItem.id,
      ),
    );
    await call(
      `/v1/sessions/${authorSession}/revise`,
      {
        claim_id: literatureClaim.claim_id,
        base_version: 2,
        kind: "conjecture",
        statement: "Every element in the specified class has a unique right identity.",
        falsifier: "One element with two distinct right identities.",
      },
      author,
      201,
    );
    const afterKindChange = await pack(authorSession, author, "literature");
    assert.ok(
      !afterKindChange.items.some((item) => item.id.startsWith(`${literatureClaim.claim_id}@`)),
      "a later claim kind cannot inherit its previous literature classification",
    );

    console.log(
      JSON.stringify({
        stage: "packs-journey-passed",
        kind: "packs-real-bindings",
        status: "pass",
        formal_kinds: [...kinds],
        boundary:
          "real local Workerd/D1; cursor-aware orientation/formulation, review-queue, formal, literature versions/visibility/privacy, triage, event-tail JSON/TOON faces",
      }),
    );
  },
);
