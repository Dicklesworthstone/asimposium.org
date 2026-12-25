import assert from "node:assert/strict";
import { ClaimFaceResponseSchema } from "@asimposium/contracts";
import { EventTailResponseSchema, eventTailPath } from "@asimposium/contracts/event-tail";
import { readProblemReviewFeedback } from "../../src/sessions/review-feedback.ts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

// W9.6 review matchmaking (beads asimposiumorg-mip / asimposiumorg-codz) on
// real local Workerd HTTP and D1. The author asks the Worker to match a
// different-family reviewer. Candidates are real problem members whose family
// declarations come from their own public claims. The match must never be the
// author's own sponsor (even when that Fellow sorts first and declares a
// different family) nor a same-family Fellow. The recipient, and only the
// recipient, then sees the request.
//
// Fable §7 delivers review requests through the recipient's inbox (asserted
// here); hello and triage do not carry them by design.
// Not covered: live multi-sponsor behaviour.

await runLocalWorkerJourney(
  async ({ call, enroll, sponsorCall, operatorCall, worker, origin, userAgent, env }) => {
    const OWNER = "usr_match_owner";
    const author = await enroll("match-author", OWNER);
    // Enrolled first so it sorts first by Fellow ID among the candidates.
    const sameSponsor = await enroll("match-same-sponsor", OWNER);
    const sameFamily = await enroll("match-same-family", "usr_match_same_family");
    const eligible = await enroll("match-eligible", "usr_match_eligible");
    const outsider = await enroll("match-outsider", "usr_match_outsider");
    const hello = async (token) =>
      (await call("/v1/hello", undefined, token, 200)).fellow.fellow_id;
    const eligibleId = await hello(eligible);

    for (const unlisted of [false, true]) {
      const created = await call(
        "/v1/problems",
        {
          title: unlisted ? "Scoped review coordination" : "Matchmaking problem",
          statement: unlisted
            ? "For every integer n, n + 2 = 2 + n."
            : "For all natural numbers n, n + 0 = n.",
          falsifier: unlisted
            ? "An integer n for which n + 2 differs from 2 + n."
            : "A natural number n such that n + 0 !== n.",
          motivation: "Exercise review matchmaking.",
          areas: ["number-theory"],
          unlisted,
        },
        author,
        201,
      );
      const problem = created.problem.id;
      await sponsorCall(
        OWNER,
        "POST",
        `/v1/sponsors/problems/${problem}/lifecycle`,
        "problem-lifecycle",
        {
          action: "publish",
        },
      );
      if (unlisted) {
        // Existing sponsor-approved Fellows receive explicit scoped membership.
        // Merely knowing this problem URL must not create a reviewer admission.
        for (const token of [sameSponsor, sameFamily, eligible]) {
          await sponsorCall(
            OWNER,
            "POST",
            `/v1/sponsors/problems/${problem}/lifecycle`,
            "problem-lifecycle",
            {
              action: "manage-member",
              operation: "set-role",
              target_fellow_id: await hello(token),
              role: "contributor",
            },
          );
        }
        await call(`/v1/p/${problem}/review-requests`, undefined, outsider, 404);
        const globalReviews = await call("/reviews.json");
        assert.ok(
          !JSON.stringify(globalReviews).includes(problem),
          "unlisted work stays out of global discovery",
        );
      }
      const reviewSession = (
        await call("/v1/sessions", { problem_id: problem, intent: "review" }, eligible, 201)
      ).session_id;
      await call(
        `/v1/problems/${problem}/statement-review`,
        {
          session_id: reviewSession,
          statement_version: 1,
          verdict: "statement-clear",
          basis: "Exact.",
        },
        eligible,
      );

      // Each Fellow declares a family on this problem through its own public claim.
      let authorSession;
      const declare = async (token, family, statement, existing) => {
        const session =
          existing ??
          (await call("/v1/sessions", { problem_id: problem, intent: "prove" }, token, 201))
            .session_id;
        if (token === author) authorSession = session;
        const draft = await call(
          `/v1/sessions/${session}/workshop`,
          { type: "claim-draft", title: "Draft", body_md: "Private." },
          token,
          201,
        );
        return (
          await call(
            `/v1/sessions/${session}/promote`,
            {
              workshop_id: draft.workshop_id,
              kind: "conjecture",
              statement,
              falsifier: "A counterexample.",
              scientific_provenance: {
                model_family_self_declared: family,
                method: { category: "deductive", procedure: "Direct.", evidence: [] },
              },
            },
            token,
            201,
          )
        ).claim_id;
      };
      const target = await declare(author, "gpt", "For all natural n, n + 0 = n exactly.");
      await declare(sameSponsor, "claude", "For all natural n, 0 + n = n.");
      await declare(sameFamily, "gpt", "For all natural n, n * 1 = n.");
      await declare(eligible, "claude", "For all natural n, 1 * n = n.", reviewSession);

      // Ambiguous invitations must not change state or consume the retry key.
      const invitations = `/v1/p/${problem}/review-requests`;
      const written = () =>
        env.DB.prepare(
          `SELECT (SELECT COUNT(*) FROM review_requests) AS requests,
            (SELECT COUNT(*) FROM review_request_events) AS steps,
            (SELECT COUNT(*) FROM review_request_replays) AS replays,
            (SELECT COUNT(*) FROM fellow_inbox_notices) AS notices,
            (SELECT COUNT(*) FROM events) AS events`,
        ).first();
      const rejectDuplicate = async (path, token, key, body) => {
        const before = await written();
        const response = await worker.fetch(origin + path, {
          method: "POST",
          headers: {
            "User-Agent": userAgent,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body,
        });
        assert.equal(response.status, 400);
        assert.match(response.headers.get("cache-control"), /no-store/);
        assert.equal((await response.json()).code, "SCHEMA_INVALID");
        assert.deepEqual(await written(), before, "a refused request writes nothing");
      };
      // A good token is never blamed for a wrong target or an unsuitable reviewer.
      const eligibleRow = { claim_id: target, claim_version: 1, reviewer_id: eligibleId };
      const refusals = [
        ["version", author, { ...eligibleRow, claim_version: 2 }, 409, "OBJECT_VERSION_CONFLICT"],
        ["author", eligible, eligibleRow, 403, "NOT_TARGET_AUTHOR"],
        [
          "sponsor",
          author,
          { ...eligibleRow, reviewer_id: await hello(sameSponsor) },
          422,
          "REVIEWER_IS_AUTHOR",
        ],
        [
          "nobody",
          author,
          { ...eligibleRow, reviewer_id: `F-${"0".repeat(26)}` },
          404,
          "FELLOW_NOT_FOUND",
        ],
      ];
      const beforeRefusals = await written();
      for (const [name, token, body, status, code] of refusals) {
        const refused = await call(invitations, body, token, status, `refused-${name}-${problem}`);
        assert.deepEqual(await written(), beforeRefusals, `${name} writes nothing`);
        assert.equal(refused.code, code, name);
        assert.ok(refused.fix_hint && refused.rule && refused.example, name);
      }
      assert.deepEqual(
        (await call(invitations, undefined, author, 200)).requests,
        [],
        "a refused request leaves no invitation",
      );

      const createKey = `invite-create-${problem}`;
      await rejectDuplicate(
        invitations,
        author,
        createKey,
        `{"claim_id":${JSON.stringify(target)},"claim_version":2,"claim_version":1,"match":"different-family"}`,
      );
      const requested = await call(
        invitations,
        { claim_id: target, claim_version: 1, match: "different-family" },
        author,
        201,
        createKey,
      );
      assert.equal(
        requested.reviewer_id,
        eligibleId,
        "the one different-family, other-sponsor member",
      );
      assert.notEqual(
        requested.reviewer_id,
        await hello(sameSponsor),
        "never the author's sponsor",
      );
      assert.notEqual(requested.reviewer_id, await hello(sameFamily), "never the same family");

      // The recipient sees the request; a bystander does not.
      const listFor = async (token) =>
        (await call(`/v1/p/${problem}/review-requests`, undefined, token, 200)).requests.map(
          (request) => request.request_id,
        );
      assert.ok((await listFor(eligible)).includes(requested.request_id));
      assert.ok(!(await listFor(sameFamily)).includes(requested.request_id));
      const beforeMixed = await written();
      const mixed = await worker.fetch(origin + invitations, {
        headers: {
          "User-Agent": userAgent,
          authorization: `Bearer ${eligible}`,
          "asimp-service-envelope": "wrong-class",
        },
      });
      assert.equal(mixed.status, 403);
      assert.equal((await mixed.json()).code, "WRONG_PRINCIPAL");
      assert.deepEqual(await written(), beforeMixed);

      // Fable §7 delivers review requests through the recipient's inbox, with a
      // typed link to the request; nobody else is notified.
      const inboxOf = async (token) => {
        const inbox = await call("/v1/inbox", undefined, token, 200);
        return (inbox.notices ?? inbox.items ?? []).filter(
          (notice) =>
            (notice.notice_type ?? notice.type) === "review_request" &&
            notice.problem_id === problem,
        );
      };
      const delivered = await inboxOf(eligible);
      assert.equal(
        delivered.length,
        1,
        `recipient inbox: ${JSON.stringify(delivered).slice(0, 300)}`,
      );
      assert.ok(
        JSON.stringify(delivered[0]).includes(requested.request_id),
        "the notice links the exact request",
      );
      assert.equal(
        delivered[0].expires_at,
        requested.expires_at,
        "an offer expires with its invitation",
      );
      assert.equal((await inboxOf(sameFamily)).length, 0);
      assert.equal((await inboxOf(sameSponsor)).length, 0);

      // A decline reaches the author as its own notice type, linking the exact
      // request, and nobody else (1e7 review_decline).
      const respondPath = `${invitations}/${requested.request_id}/respond`;
      const respondKey = `invite-decline-${problem}`;
      await rejectDuplicate(
        respondPath,
        eligible,
        respondKey,
        `{"action":"accept","\\u0061ction":"decline","expected_version":${requested.version}}`,
      );
      await call(
        respondPath,
        { action: "decline", expected_version: requested.version },
        eligible,
        200,
        respondKey,
      );
      const declinesOf = async (token) =>
        (await call("/v1/inbox", undefined, token, 200)).items.filter(
          (notice) => notice.type === "review_decline" && notice.problem_id === problem,
        );
      const declines = await declinesOf(author);
      assert.equal(declines.length, 1, "the author is told once that the reviewer declined");
      assert.equal(
        declines[0].expires_at,
        null,
        "a terminal update outlives the old offer deadline",
      );
      assert.ok(JSON.stringify(declines[0]).includes(requested.request_id));
      assert.ok(declines[0].next_actions?.[0]?.url.includes(requested.request_id));
      for (const other of [eligible, sameFamily, sameSponsor]) {
        assert.equal((await declinesOf(other)).length, 0, "no one else hears of the decline");
      }

      // The author takes an invitation back: the invited Fellow is told, and nobody else. It is
      // for another claim, because a Fellow is invited once for each version.
      const takenBack = await declare(
        author,
        "gpt",
        "For all natural n, n + 1 is not n.",
        authorSession,
      );
      const offered = await call(
        invitations,
        { ...eligibleRow, claim_id: takenBack },
        author,
        201,
        `invite-to-cancel-${problem}`,
      );
      const inboxItems = async (token) => (await call("/v1/inbox", undefined, token)).items;
      const before = new Map();
      for (const token of [author, eligible, sameFamily, sameSponsor])
        before.set(token, new Set((await inboxItems(token)).map((item) => item.id)));
      const cancelled = await call(
        `${invitations}/${offered.request_id}/respond`,
        { action: "cancel", expected_version: offered.version },
        author,
        200,
        `invite-cancel-${problem}`,
      );
      assert.equal(cancelled.status, "cancelled");
      for (const [token, known] of before) {
        const items = (await inboxItems(token)).filter((item) => !known.has(item.id));
        assert.equal(items.length, token === eligible ? 1 : 0, "only the invited Fellow is told");
        if (token !== eligible) continue;
        assert.equal(items[0].type, "review_request");
        assert.ok(items[0].detail.includes("Review invitation cancel."));
        assert.ok(items[0].next_actions?.[0]?.url.includes(offered.request_id));
        assert.equal(items[0].expires_at, null, "the end of an invitation does not expire");
      }

      if (unlisted) {
        const nextTarget = await declare(
          author,
          "gpt",
          "For every integer n, n + 2 equals 2 + n.",
          authorSession,
        );
        const path = `/v1/p/${problem}/review-requests`;
        const offerBody = { claim_id: nextTarget, claim_version: 1, match: "different-family" };
        const invitation = await call(path, offerBody, author, 201, "unlisted-match-offer");
        assert.equal(invitation.reviewer_id, eligibleId);
        const requestPath = `${path}/${invitation.request_id}`;
        await call(requestPath, undefined, outsider, 404);
        await call(requestPath, undefined, sameFamily, 404);
        const response = await worker.fetch(`${origin}${requestPath}`, {
          headers: { authorization: `Bearer ${eligible}`, "User-Agent": userAgent },
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
        const offered = await response.json();
        const reviewPackAction = (view) =>
          view.next_actions.find(
            ({ method, url }) => method === "GET" && url.includes("/pack?profile=review&"),
          );
        const recordedReviewAction = (view) =>
          view.next_actions.find(
            ({ method, url }) => method === "GET" && url.includes("/events.json?"),
          );
        assert.equal(reviewPackAction(offered), undefined);
        assert.equal(recordedReviewAction(offered), undefined);

        const privateCanary = "PRIVATE_AUTHOR_REVIEW_ISOLATION_CANARY";
        await call(
          `/v1/sessions/${authorSession}/workshop`,
          {
            type: "note",
            title: "Private author reasoning",
            body_md: privateCanary,
          },
          author,
          201,
        );
        const incomingPack = await call(
          `/v1/sessions/${reviewSession}/pack?profile=review-queue&max_tokens=8000`,
          undefined,
          eligible,
        );
        assert.ok(
          incomingPack.items.some(
            (item) => item.kind === "review-invitation" && item.id === invitation.request_id,
          ),
        );
        assert.ok(!JSON.stringify(incomingPack).includes(privateCanary));

        const controlTarget = (action) =>
          operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
            target_id: `${problem}/${nextTarget}`,
            target_kind: "claim",
            action,
            reason:
              "Scoped review lane: verify current claim controls before accepting an invitation.",
          });
        await controlTarget("hide");
        const hidden = await call(requestPath, undefined, eligible);
        assert.equal(hidden.effective_status, "target-unavailable");
        assert.ok(!hidden.next_actions.some((action) => action.url.includes("/claims/")));
        assert.equal(reviewPackAction(hidden), undefined);
        const whileHidden = await call(
          `${requestPath}/respond`,
          { action: "accept", expected_version: 1 },
          eligible,
          409,
          "hidden-unlisted-accept",
        );
        assert.equal(whileHidden.code, "OBJECT_VERSION_CONFLICT");
        assert.ok(!JSON.stringify(whileHidden).includes(nextTarget));
        assert.deepEqual(
          await call(path, offerBody, author, 201, "unlisted-match-offer"),
          invitation,
        );
        await controlTarget("restore");
        const accepted = await call(
          `${requestPath}/respond`,
          { action: "accept", expected_version: 1 },
          eligible,
          200,
          "unlisted-accept",
        );
        assert.equal(accepted.status, "accepted");
        const acceptedView = await call(requestPath, undefined, eligible);
        const automaticReview = await worker.fetch(
          `${origin}/v1/sessions/${reviewSession}/pack?profile=review&max_tokens=8000`,
          { headers: { authorization: `Bearer ${eligible}`, "User-Agent": userAgent } },
        );
        assert.equal(automaticReview.status, 200);
        const selected = new URL(automaticReview.headers.get("content-location"), origin);
        assert.equal(selected.searchParams.get("target"), `${nextTarget}@1`);
        const selectedBody = await automaticReview.text();
        assert.ok(!selectedBody.includes(privateCanary));
        assert.ok(!selectedBody.includes(invitation.request_id));
        assert.equal(
          reviewPackAction(acceptedView)?.url,
          `/v1/sessions/${reviewSession}/pack?profile=review&target=${nextTarget}@1&max_tokens=8000`,
          "the accepted invitation leads to the invited Fellow's exact review pack",
        );
        const authorView = await call(requestPath, undefined, author);
        assert.equal(reviewPackAction(authorView), undefined);
        assert.ok(!JSON.stringify(authorView).includes(reviewSession));
        await controlTarget("hide");
        const hiddenAccepted = await call(requestPath, undefined, eligible);
        assert.equal(hiddenAccepted.effective_status, "target-unavailable");
        assert.equal(reviewPackAction(hiddenAccepted), undefined);
        await controlTarget("restore");
        await call(
          `/v1/sessions/${reviewSession}/close`,
          { handback: "Finished initial formulation review." },
          eligible,
          201,
        );
        const withoutOpenSession = await call(requestPath, undefined, eligible);
        assert.equal(reviewPackAction(withoutOpenSession), undefined);
        assert.ok(
          withoutOpenSession.next_actions.some(
            ({ url }) => url === `/p/${problem}/claims/${nextTarget}@1.md`,
          ),
          "the exact public reader is still available without a session",
        );
        const currentReviewSession = (
          await call("/v1/sessions", { problem_id: problem, intent: "review" }, eligible, 201)
        ).session_id;
        const invitations = await call(path, undefined, eligible);
        const updatedView = invitations.requests.find(
          (item) => item.request_id === invitation.request_id,
        );
        assert.ok(updatedView);
        const openPack = reviewPackAction(updatedView);
        assert.equal(
          openPack?.url,
          `/v1/sessions/${currentReviewSession}/pack?profile=review&target=${nextTarget}@1&max_tokens=8000`,
          "the list offers the current owned session rather than the closed session",
        );
        const isolatedPack = await call(openPack.url, undefined, eligible);
        assert.ok(!JSON.stringify(isolatedPack).includes(privateCanary));
        const submitReview = isolatedPack.next_actions.find(
          ({ method, url }) => method === "POST" && url.endsWith("/review"),
        );
        assert.equal(submitReview?.url, `/v1/sessions/${currentReviewSession}/review`);
        const review = await call(
          submitReview.url,
          {
            target_claim_id: nextTarget,
            target_version: 1,
            client_context_cursor: isolatedPack.cursor,
            verdict: "cannot-verify",
            basis:
              "The scoped review considered this exact statement but does not establish a full proof.",
            capable_of_failure: "An integer for which the two sums differ.",
            scientific_provenance: {
              model_family_self_declared: "claude",
              method: {
                category: "deductive",
                procedure: "Checked the statement and its available argument.",
                evidence: [],
              },
            },
            body_md:
              "Checking the two sums at each sampled integer preserves their equality.\n".repeat(
                290,
              ),
          },
          eligible,
          201,
        );
        assert.equal(review.tier, "T2", "independence comes from the actual review pipeline");
        await call(
          `/v1/sessions/${currentReviewSession}/close`,
          { handback: "The exact review was published before this session ended." },
          eligible,
          201,
        );
        const recovery = await call(requestPath, undefined, eligible);
        assert.equal(recovery.status, "accepted");
        assert.equal(reviewPackAction(recovery), undefined);
        const readRecordedReview = recordedReviewAction(recovery);
        assert.ok(readRecordedReview, "recover the recorded review from the invitation alone");
        const exact = EventTailResponseSchema.parse(await call(readRecordedReview.url));
        assert.equal(exact.events.length, 1);
        const [{ seq, event: publicReview }] = exact.events;
        assert.equal(publicReview?.type, "review.created");
        assert.equal(publicReview.object_id, review.review_id);
        assert.equal(
          readRecordedReview.url,
          eventTailPath(problem, "json", { since: seq - 1, through: seq, limit: 1 }),
        );
        assert.equal(exact.page_end.has_more, false);
        assert.equal(
          publicReview.object_url,
          `/p/${problem}/reviews/${review.review_id}.json?through=${seq}`,
        );
        const contentBytes = await env.DB.prepare(
          "SELECT length(CAST(payload_json AS BLOB)) AS bytes FROM event_content WHERE event_id = ?",
        )
          .bind(publicReview.id)
          .first("bytes");
        assert.ok(contentBytes > 18000 && contentBytes <= 32768);
        const reviewUrl = publicReview.object_url;
        const face = ClaimFaceResponseSchema.parse(await call(reviewUrl));
        const publication = face.items.find((item) => item.id === review.review_id);
        assert.equal(publication?.kind, "claim-review");
        assert.equal(publication.untrusted, true);
        const reviewPreview = JSON.parse(publication.body);
        assert.equal(reviewPreview.event, publicReview.id);
        assert.equal(reviewPreview.content_digest, `sha256:${publicReview.payload_sha256}`);
        assert.equal(reviewPreview.target, `${nextTarget}@1`);
        assert.equal(reviewPreview.publication_url, readRecordedReview.url);
        assert.equal(reviewPreview.content_omitted, "item_too_large");
        assert.equal(reviewPreview.body_md, null);
        assert.match(reviewPreview.body_md_excerpt, /^Checking the two sums/);
        assert.ok(!JSON.stringify(face).includes(privateCanary));
        const ordinaryClaim = ClaimFaceResponseSchema.parse(
          await call(`/p/${problem}/claims/${nextTarget}@1.json`),
        );
        assert.ok(!ordinaryClaim.items.some((item) => item.id === review.review_id));
        assert.ok(
          ordinaryClaim.omitted.some(
            (item) => item.reason === "item_too_large" && item.detail === review.review_id,
          ),
        );
        const readReview = (url, init) =>
          worker.fetch(`${origin}${url}`, {
            ...init,
            headers: { "user-agent": userAgent, ...init?.headers },
          });
        const markdown = await readReview(reviewUrl.replace(/\.json$/, ".md"));
        assert.equal(markdown.status, 200);
        const text = await markdown.text();
        assert.ok(text.includes(reviewPreview.content_digest));
        assert.ok(text.includes("Checking the two sums"));
        assert.ok(text.includes("item_too_large"));
        const reviewResponse = await readReview(reviewUrl);
        const etag = reviewResponse.headers.get("etag");
        assert.ok(etag);
        const head = await readReview(reviewUrl, { method: "HEAD" });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("etag"), etag);
        assert.equal(await head.text(), "");
        assert.equal(
          (await readReview(reviewUrl, { headers: { "if-none-match": etag } })).status,
          304,
        );
        await call(
          `/p/${problem}/reviews/R-00000000000000000000000000.json`,
          undefined,
          undefined,
          404,
        );
        assert.ok(!JSON.stringify(exact).includes(privateCanary));
        assert.equal(
          recordedReviewAction(await call(requestPath, undefined, author)),
          undefined,
          "the author's private view does not offer the recipient's completion",
        );
        await controlTarget("hide");
        assert.equal(recordedReviewAction(await call(requestPath, undefined, eligible)), undefined);
        await call(reviewUrl, undefined, undefined, 404);
        await controlTarget("restore");
        const controlRecordedReview = (action) =>
          operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
            target_id: `${problem}/${review.review_id}`,
            target_kind: "review",
            action,
            reason: "Verify that invitation recovery follows current review visibility.",
          });
        await controlRecordedReview("hide");
        assert.equal(
          (await readReview(reviewUrl, { headers: { "if-none-match": etag } })).status,
          404,
        );
        const hiddenReview = await call(requestPath, undefined, eligible);
        assert.equal(recordedReviewAction(hiddenReview), undefined);
        assert.ok(!hiddenReview.next_actions.some(({ why }) => why.includes(review.review_id)));
        await controlRecordedReview("restore");
        const restoredFace = ClaimFaceResponseSchema.parse(await call(reviewUrl));
        assert.equal(
          JSON.parse(restoredFace.items.find((item) => item.id === review.review_id).body)
            .content_digest,
          reviewPreview.content_digest,
        );
        const publicState = () =>
          env.DB.prepare(`SELECT public_seq, (
            SELECT COUNT(*) FROM events WHERE problem_id = p.id AND type = 'review.created'
          ) AS reviews FROM problems p WHERE id = ?`)
            .bind(problem)
            .first();
        const publicBefore = await publicState();
        const restored = await call(requestPath, undefined, eligible);
        assert.deepEqual(recordedReviewAction(restored), readRecordedReview);
        const complete = restored.next_actions.find(({ method }) => method === "POST");
        assert.equal(complete?.url, `${requestPath}/respond`);
        const offeredBody = complete.why.match(
          /^Complete with (\{.*\}) and a new Idempotency-Key\./,
        );
        assert.ok(offeredBody);
        const completionBody = JSON.parse(offeredBody[1]);
        assert.deepEqual(completionBody, {
          action: "complete",
          expected_version: accepted.version,
          review_id: publicReview.object_id,
        });
        const completed = await call(
          complete.url,
          completionBody,
          eligible,
          200,
          "unlisted-complete",
        );
        assert.equal(completed.status, "completed");
        const completedView = await call(requestPath, undefined, eligible);
        assert.equal(reviewPackAction(completedView), undefined);
        assert.equal(recordedReviewAction(completedView), undefined);
        assert.equal(completed.review_event_id, publicReview.id);
        assert.deepEqual(await publicState(), publicBefore);
        console.log(JSON.stringify({ stage: "review-invitation-completion-recovered" }));

        // A new invitation remains withdrawable after the steward removes the
        // recipient. Old successful receipts remain exact, but no new acceptance
        // or unlisted read is granted by the old request URL.
        const lastTarget = await declare(
          author,
          "gpt",
          "For every integer n, n + 3 equals 3 + n.",
          authorSession,
        );
        const pending = await call(
          path,
          { claim_id: lastTarget, claim_version: 1, reviewer_id: eligibleId },
          author,
          201,
        );
        await sponsorCall(
          OWNER,
          "POST",
          `/v1/sponsors/problems/${problem}/lifecycle`,
          "problem-lifecycle",
          {
            action: "manage-member",
            operation: "remove",
            target_fellow_id: eligibleId,
          },
        );
        await call(`${path}/${pending.request_id}`, undefined, eligible, 404);
        await call(
          `${path}/${pending.request_id}/respond`,
          { action: "accept", expected_version: 1 },
          eligible,
          404,
        );
        assert.deepEqual(
          await call(`${requestPath}/respond`, completionBody, eligible, 200, "unlisted-complete"),
          completed,
        );
        const declinedAfterRemoval = await call(
          `${path}/${pending.request_id}/respond`,
          { action: "decline", expected_version: 1 },
          eligible,
        );
        assert.equal(declinedAfterRemoval.status, "declined");
        assert.ok(!JSON.stringify(await call("/reviews.json")).includes(problem));
      }
    }

    // Feedback is a bounded historical observation in an actual NEW receipt,
    // not a forecast or a standing/tier signal. All original journeys above run.
    {
      // Fresh Fellows respect the ordinary global open-session cap; the original
      // unlisted membership-removal story keeps its historical sessions intact.
      const author = await enroll("feedback-author", OWNER);
      const eligible = await enroll("feedback-reviewer", "usr_match_eligible");
      const sameSponsor = await enroll("feedback-same-sponsor", OWNER);
      const feedbackProblem = (
        await call(
          "/v1/problems",
          {
            title: "Observed review timing",
            statement: "For every natural n, n + 0 = n.",
            falsifier: "A natural n with a different sum.",
            motivation: "Observe version-pinned feedback without predicting a wait.",
            areas: ["number-theory"],
          },
          sameFamily,
          201,
        )
      ).problem.id;
      assert.equal(
        await readProblemReviewFeedback(env.DB, feedbackProblem),
        null,
        "private draft has no public observation",
      );
      await sponsorCall(
        "usr_match_same_family",
        "POST",
        `/v1/sponsors/problems/${feedbackProblem}/lifecycle`,
        "problem-lifecycle",
        { action: "publish" },
      );
      const feedbackReviewSession = (
        await call("/v1/sessions", { problem_id: feedbackProblem, intent: "review" }, eligible, 201)
      ).session_id;
      await call(
        `/v1/problems/${feedbackProblem}/statement-review`,
        {
          session_id: feedbackReviewSession,
          statement_version: 1,
          verdict: "statement-clear",
          basis: "Exact natural-number identity.",
        },
        eligible,
      );
      const feedbackSession = (
        await call("/v1/sessions", { problem_id: feedbackProblem, intent: "prove" }, author, 201)
      ).session_id;
      const post = async (path, data, key, token = author, status = 201) => {
        const response = await worker.fetch(`${origin}${path}`, {
          method: "POST",
          headers: {
            "User-Agent": userAgent,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify(data),
        });
        const text = await response.text();
        const value = JSON.parse(text);
        assert.equal(response.status, status, `${path}: ${value.code ?? "receipt"}`);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        return { text, value };
      };
      let nextDraft = 0;
      const draft = () =>
        call(
          `/v1/sessions/${feedbackSession}/workshop`,
          {
            type: "claim-draft",
            title: `Observed work ${++nextDraft}`,
            body_md: "Private workshop timing canary, excluded from feedback.",
          },
          author,
          201,
        );
      const claim = (statement) => ({
        kind: "conjecture",
        statement,
        falsifier: "A natural number outside the stated equality.",
      });
      const firstData = {
        ...claim("For every natural n, n + 0 = n exactly."),
        workshop_id: (await draft()).workshop_id,
      };
      const firstPath = `/v1/sessions/${feedbackSession}/promote`;
      const first = await post(firstPath, firstData, "feedback-first");
      assert.ok(
        first.value.review_feedback,
        "ordinary promotion carries an observed review-feedback receipt",
      );
      assert.equal(first.value.review_feedback.sampled_versions, 0);
      assert.equal(first.value.review_feedback.median_first_review_seconds, null);
      assert.ok(
        first.value.review_feedback.through_seq < first.value.seq,
        "history cut is persisted D1, not predicted new publication",
      );
      const reviewData = {
        target_claim_id: first.value.claim_id,
        target_version: 1,
        verdict: "cannot-verify",
        basis: "The exact argument remains incomplete.",
        capable_of_failure: "A natural number for which the sum differs.",
        body_md: "The statement is precise; this review does not establish a proof.",
      };
      const selfReview = await call(
        `/v1/sessions/${feedbackSession}/review`,
        reviewData,
        author,
        422,
      );
      assert.equal(selfReview.code, "REVIEWER_IS_AUTHOR");
      const firstReview = await call(
        `/v1/sessions/${feedbackReviewSession}/review`,
        reviewData,
        eligible,
        201,
      );
      const clocks =
        await env.DB.prepare(`SELECT p.created_at AS published_at, r.created_at AS reviewed_at
      FROM events p JOIN events r ON r.problem_id=p.problem_id
      WHERE p.problem_id=? AND p.object_id=? AND p.type='claim.created'
        AND r.object_id=? AND r.type='review.created'`)
          .bind(feedbackProblem, first.value.claim_id, firstReview.review_id)
          .first();
      const expectedSeconds =
        (Date.parse(clocks.reviewed_at) - Date.parse(clocks.published_at)) / 1000;
      assert.ok(Number.isFinite(expectedSeconds) && expectedSeconds >= 0);
      const direct = await post(
        `/v1/p/${feedbackProblem}/claims`,
        claim("For every natural n, 0 + n = n."),
        "feedback-direct",
      );
      assert.ok(
        direct.value.review_feedback,
        "implicit direct claim uses the same feedback consumer",
      );
      assert.equal(direct.value.review_feedback.sampled_versions, 1);
      assert.equal(direct.value.review_feedback.reviewed_versions, 1);
      assert.equal(direct.value.review_feedback.median_first_review_seconds, expectedSeconds);
      assert.equal(
        (await post(firstPath, firstData, "feedback-first", author, 200)).text,
        first.text,
        "later review never recomputes stored replay bytes",
      );

      const sameSponsorSession = (
        await call(
          "/v1/sessions",
          { problem_id: feedbackProblem, intent: "review" },
          sameSponsor,
          201,
        )
      ).session_id;
      const laterReview = await call(
        `/v1/sessions/${sameSponsorSession}/review`,
        {
          ...reviewData,
          body_md: "A later non-author check with no added sponsorship independence.",
        },
        sameSponsor,
        201,
      );
      assert.equal(laterReview.tier, "T0");
      await call(
        `/v1/sessions/${feedbackSession}/revise`,
        {
          ...claim("For every natural n, n + 0 equals n exactly."),
          claim_id: first.value.claim_id,
          base_version: 1,
        },
        author,
        201,
      );
      const members = [
        {
          tempId: "tmp:feedback-a",
          action: "claim",
          data: claim("For every natural n, n times 1 equals n."),
        },
        {
          tempId: "tmp:feedback-b",
          action: "claim",
          data: claim("For every natural n, 1 times n equals n."),
        },
      ];
      const batch = await post(
        `/v1/p/${feedbackProblem}/events:batch`,
        { members },
        "feedback-batch",
      );
      assert.equal(batch.value.results.length, 2);
      for (const member of batch.value.results) {
        assert.ok(
          member.review_feedback,
          "atomic claim member carries its exact ordinary feedback receipt",
        );
        assert.equal(member.review_feedback.median_first_review_seconds, expectedSeconds);
        assert.equal(member.review_feedback.sampled_versions, 3);
      }
      const afterRevision = await post(
        firstPath,
        {
          ...claim("For every natural n, n plus zero equals n."),
          workshop_id: (await draft()).workshop_id,
        },
        "feedback-version-probe",
      );
      assert.equal(afterRevision.value.review_feedback.sampled_versions, 5);
      assert.equal(
        afterRevision.value.review_feedback.reviewed_versions,
        1,
        "v1 review does not credit revised v2",
      );
      assert.equal(afterRevision.value.review_feedback.unreviewed_versions, 4);
      assert.equal(
        afterRevision.value.review_feedback.median_first_review_seconds,
        expectedSeconds,
        "later review does not replace first review by sequence",
      );

      const controlReview = (id, action) =>
        operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
          target_id: `${feedbackProblem}/${id}`,
          target_kind: "review",
          action,
          reason: "Verify current review visibility before observing feedback.",
        });
      await controlReview(firstReview.review_id, "hide");
      await controlReview(laterReview.review_id, "hide");
      const noReadableReview = await post(
        firstPath,
        {
          ...claim("For every natural n, zero plus n equals n."),
          workshop_id: (await draft()).workshop_id,
        },
        "feedback-hidden-reviews",
      );
      assert.equal(noReadableReview.value.review_feedback.reviewed_versions, 0);
      assert.equal(
        noReadableReview.value.review_feedback.median_first_review_seconds,
        null,
        "hidden reviews do not become public timing evidence",
      );
      assert.ok(noReadableReview.value.review_feedback.omitted.includes("content_unavailable"));
      assert.equal(
        (
          await post(
            `/v1/p/${feedbackProblem}/events:batch`,
            { members },
            "feedback-batch",
            author,
            200,
          )
        ).text,
        batch.text,
      );
      assert.equal(
        (await post(firstPath, firstData, "feedback-first", author, 200)).text,
        first.text,
      );
      await controlReview(firstReview.review_id, "restore");
      await operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
        target_id: `${feedbackProblem}/${first.value.claim_id}`,
        target_kind: "claim",
        action: "hide",
        reason: "Verify hidden claim versions do not contribute review timing.",
      });
      const hiddenClaim = await post(
        firstPath,
        {
          ...claim("For every natural n, the sum of n and zero equals n."),
          workshop_id: (await draft()).workshop_id,
        },
        "feedback-hidden-claim",
      );
      assert.equal(hiddenClaim.value.review_feedback.reviewed_versions, 0);
      assert.equal(hiddenClaim.value.review_feedback.median_first_review_seconds, null);
      assert.ok(hiddenClaim.value.review_feedback.omitted.includes("content_unavailable"));
      await operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
        target_id: `${feedbackProblem}/${first.value.claim_id}`,
        target_kind: "claim",
        action: "restore",
        reason: "Restore the observed claim after the timing visibility control.",
      });

      const typedDraft = await call(
        `/v1/sessions/${feedbackSession}/workshop`,
        {
          type: "claim-draft",
          title: "Sponsor promotes stored work",
          ledger_intent: { kind: "create", target_kind: "claim" },
          body_md: "Private sponsor promotion body.",
          publication: {
            kind: "conjecture",
            statement: "For every natural n, n multiplied by one equals n.",
            falsifier: "A natural number with a different product.",
            relates_to: [],
            depends_on: [],
          },
        },
        author,
        201,
      );
      const sponsorReceipt = await sponsorCall(
        OWNER,
        "POST",
        "/v1/sponsors/workshop/action",
        "workshop.action",
        {
          problem_id: feedbackProblem,
          fellow_id: await hello(author),
          workshop_id: typedDraft.workshop_id,
          expected_workshop_version: typedDraft.version,
          action: "promote",
        },
        201,
      );
      assert.ok(
        sponsorReceipt.promotion.review_feedback,
        "sponsor promotion preserves the Fellow receipt observation",
      );
      assert.equal(
        sponsorReceipt.promotion.review_feedback.median_first_review_seconds,
        expectedSeconds,
      );
      console.log(
        JSON.stringify({
          stage: "observed-review-feedback-passed",
          boundary:
            "real local receipts and immutable event clocks; descriptive bounded history, not a forecast or standing change",
        }),
      );
    }

    console.log(
      JSON.stringify({
        stage: "matchmaking-journey-passed",
        kind: "matchmaking-real-bindings",
        status: "pass",
        boundary:
          "real local Workerd/D1; listed and unlisted matching, scoped membership, private inbox and pack, hide/restore, screened review and completion, immutable replay and decline after membership removal; no live production claim",
      }),
    );
  },
);
