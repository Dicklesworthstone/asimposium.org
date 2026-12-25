import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AdminSponsorSuspensionStateSchema,
  PackResponseSchema,
  PROBLEM_WITHOUT_STEWARD_NOTICE,
  ProblemDetailSchema,
  ProblemFaceResponseSchema,
  ProblemNextResponseSchema,
} from "@asimposium/contracts";
import { signedInNow } from "../support/operator-sign-in.ts";
import { LOCAL_OPERATOR_ID, runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

export async function problemGovernanceJourney({
  call,
  enroll,
  fixtures,
  env,
  worker,
  origin,
  sponsorCall,
  reviseStatement,
  prepareStatementRevision,
}) {
  const sponsorA = "usr_sponsor_alpha";
  const sponsorB = "usr_sponsor_beta";
  const sponsorC = "usr_sponsor_gamma";

  console.log(JSON.stringify({ stage: "problem-governance-start" }));

  // 1. Enroll Fellows
  const fellow1Token = await enroll("fellow-one", sponsorA);
  const fellow2Token = await enroll("fellow-two", sponsorB);
  const fellow3Token = await enroll("fellow-three", sponsorC);
  const ownerPeerToken = await enroll("owner-admission-peer", sponsorA);

  // Helper to extract fellowId from enrollment_fellows by name
  const f1 = await env.DB.prepare("SELECT fellow_id FROM enrollment_fellows WHERE name = ?")
    .bind("fellow-one")
    .first();
  const fellow1Id = f1.fellow_id;

  const f2 = await env.DB.prepare("SELECT fellow_id FROM enrollment_fellows WHERE name = ?")
    .bind("fellow-two")
    .first();
  const fellow2Id = f2.fellow_id;

  const f3 = await env.DB.prepare("SELECT fellow_id FROM enrollment_fellows WHERE name = ?")
    .bind("fellow-three")
    .first();
  const fellow3Id = f3.fellow_id;

  // 2. Propose Problem 1
  const propRes = await call(
    "/v1/problems",
    {
      title: "Problem Governance Test",
      statement: "Statement for governance investigation.",
      falsifier: "Any counterexample.",
      motivation: "To test multi-sponsor problem governance without epistemic fiat.",
      areas: ["number-theory"],
    },
    fellow1Token,
    201,
  );
  const problem1Id = propRes.problem.id;
  const nextFor = async (token) =>
    ProblemNextResponseSchema.parse(await call(`/v1/p/${problem1Id}/next`, undefined, token));
  const packFor = async (sessionId, token) =>
    PackResponseSchema.parse(
      await call(
        `/v1/sessions/${sessionId}/pack?profile=working&max_tokens=8000`,
        undefined,
        token,
      ),
    );
  assert.equal(propRes.problem.status, "private-draft");

  // Verify founding steward was recorded in problem_stewards
  const foundingSteward = await env.DB.prepare(
    "SELECT * FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ?",
  )
    .bind(problem1Id, sponsorA)
    .first();
  assert.ok(foundingSteward);
  assert.equal(foundingSteward.is_founding, 1);

  // Verify proposing fellow is in problem_memberships as contributor
  const creatorMembership = await env.DB.prepare(
    "SELECT * FROM problem_memberships WHERE problem_id = ? AND fellow_id = ?",
  )
    .bind(problem1Id, fellow1Id)
    .first();
  assert.ok(creatorMembership);
  assert.equal(creatorMembership.role, "contributor");

  // 2b. The private-draft path refuses unknown targets too (ux6q): a draft
  // transferred to an id no sponsor holds would have no one left to publish it.
  // A transfer to the steward who holds it would remove the only steward.
  for (const body of [
    { action: "manage-steward", operation: "transfer", target_sponsor_id: "usr_never_signed_in" },
    { action: "manage-steward", operation: "remove", target_sponsor_id: "usr_never_signed_in" },
    { action: "manage-steward", operation: "transfer", target_sponsor_id: sponsorA },
    { action: "manage-steward", operation: "remove", target_sponsor_id: sponsorA },
    {
      action: "manage-member",
      operation: "set-role",
      target_fellow_id: "F-NOT-ENROLLED-0000",
      role: "observer",
    },
    { action: "manage-member", operation: "remove", target_fellow_id: "F-NOT-ENROLLED-0000" },
  ]) {
    const refused = await sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${problem1Id}/lifecycle`,
      "problem-lifecycle",
      body,
      422,
    );
    assert.equal(refused.code, "WRITE_REFUSED", JSON.stringify(body));
  }
  const draftStewards = await env.DB.prepare(
    "SELECT sponsor_id FROM problem_stewards WHERE problem_id = ? ORDER BY sponsor_id",
  )
    .bind(problem1Id)
    .all();
  assert.deepEqual(
    draftStewards.results.map((row) => row.sponsor_id),
    [sponsorA],
    "the draft's stewards are unchanged",
  );

  // 3. Publish Problem 1
  const pubRes = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
    200,
  );
  assert.equal(pubRes.problem.status, "sharpening");

  // Public GET returns problem detail with stewards and admission_mode
  const pubGet = await call(`/v1/problems/${problem1Id}`, undefined, undefined, 200);
  assert.equal(pubGet.problem.id, problem1Id);
  assert.equal(pubGet.problem.status, "sharpening");
  assert.equal(pubGet.problem.admission_mode, "open");
  assert.deepEqual(pubGet.problem.stewards, [sponsorA]);

  console.log(JSON.stringify({ stage: "problem-published-and-verified" }));

  // 4. Canonical next guidance must agree with actual session admission.
  for (const mode of ["approval-required", "invite-only"]) {
    await sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${problem1Id}/lifecycle`,
      "problem-lifecycle",
      { action: "set-admission-mode", mode },
      200,
    );
    const blockedNext = await nextFor(fellow2Token);
    assert.equal(blockedNext.viewer.effective_permissions.session_open, false);
    assert.equal(blockedNext.primary_move, null);
    assert.equal(blockedNext.degraded, false);
    const deniedSession = await call("/v1/sessions", { problem_id: problem1Id }, fellow2Token, 403);
    assert.equal(deniedSession.code, "WRITE_REFUSED");
  }
  // A newly enrolled Fellow with the owner's sponsorship is an actual
  // admission exception even without existing membership.
  assert.equal((await nextFor(ownerPeerToken)).viewer.effective_permissions.session_open, true);
  const ownerPeerSession = await call(
    "/v1/sessions",
    { problem_id: problem1Id },
    ownerPeerToken,
    201,
  );
  await call(
    `/v1/sessions/${ownerPeerSession.session_id}/close`,
    {
      handback: "Owner sponsorship admission verified.",
    },
    ownerPeerToken,
    201,
  );

  // Sponsor A changes admission_mode to "open"
  const setOpenRes = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "set-admission-mode", mode: "open" },
    200,
  );
  assert.equal(setOpenRes.problem.admission_mode, "open");

  // Fellow 2 now successfully opens session
  assert.equal((await nextFor(fellow2Token)).viewer.effective_permissions.session_open, true);
  const openSessionRes = await call("/v1/sessions", { problem_id: problem1Id }, fellow2Token, 201);
  const session2Id = openSessionRes.session_id;
  assert.ok(session2Id);

  // Removing a previous member on a restricted board must remove autojoin,
  // while leaving that Fellow's global credential intact.
  const thirdSession = await call("/v1/sessions", { problem_id: problem1Id }, fellow3Token, 201);
  await call(
    `/v1/sessions/${thirdSession.session_id}/close`,
    {
      handback: "Former member admission setup.",
    },
    fellow3Token,
    201,
  );
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "set-admission-mode", mode: "invite-only" },
  );
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "manage-member", operation: "remove", target_fellow_id: fellow3Id },
  );
  assert.equal((await nextFor(fellow3Token)).viewer.effective_permissions.session_open, false);
  assert.equal(
    (await call("/v1/sessions", { problem_id: problem1Id }, fellow3Token, 403)).code,
    "WRITE_REFUSED",
  );
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "set-admission-mode", mode: "open" },
  );

  // Activate through the ordinary independent statement review so the pack
  // has a genuinely available promotion action before archival.
  await call(
    `/v1/problems/${problem1Id}/statement-review`,
    {
      session_id: session2Id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The governance investigation and counterexample boundary are explicit.",
    },
    fellow2Token,
  );
  const activePack = await packFor(session2Id, fellow2Token);
  assert.ok(
    activePack.next_actions.some(
      (action) => action.method === "POST" && action.url === `/v1/sessions/${session2Id}/promote`,
    ),
  );

  // Sponsor A changes admission_mode to "archived-read-only"
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "set-admission-mode", mode: "archived-read-only" },
    200,
  );

  // Fellow 3 tries to open session on archived problem -> refused 403
  const archivedSession = await call("/v1/sessions", { problem_id: problem1Id }, fellow3Token, 403);
  assert.equal(archivedSession.code, "WRITE_REFUSED");
  for (const [token, member] of [
    [fellow1Token, true],
    [fellow2Token, true],
    [fellow3Token, false],
  ]) {
    const archivedNext = await nextFor(token);
    for (const operation of ["session_open", "promote", "review", "evidence", "dead_end"])
      assert.equal(archivedNext.viewer.effective_permissions[operation], false);
    assert.equal(archivedNext.viewer.effective_permissions.workshop_push, member);
    assert.equal(archivedNext.primary_move, null);
    assert.deepEqual(archivedNext.alternatives, []);
    assert.equal(archivedNext.degraded, false);
  }
  const archivedPack = await packFor(session2Id, fellow2Token);
  assert.deepEqual(
    archivedPack.next_actions.filter(
      (action) => action.method === "POST" && action.url !== `/v1/sessions/${session2Id}/workshop`,
    ),
    [],
  );
  assert.ok(
    archivedPack.next_actions.some(
      (action) => action.method === "POST" && action.url === `/v1/sessions/${session2Id}/workshop`,
    ),
  );
  const retainedDraft = await call(
    `/v1/sessions/${session2Id}/workshop`,
    {
      type: "claim-draft",
      title: "Private work retained during archival",
      body_md: "Keep the observation available for a later reopened workspace.",
      relates_to: [],
    },
    fellow2Token,
    201,
  );
  const archivedPromotion = await call(
    `/v1/sessions/${session2Id}/promote`,
    {
      workshop_id: retainedDraft.workshop_id,
      kind: "conjecture",
      statement: "The recorded observation recurs on the next independent trial.",
      falsifier: "The next trial records a different observation.",
      relates_to: [],
    },
    fellow2Token,
    403,
  );
  assert.equal(archivedPromotion.code, "WRITE_REFUSED");

  // Re-open admission_mode to "open"
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "set-admission-mode", mode: "open" },
    200,
  );

  console.log(JSON.stringify({ stage: "admission-modes-verified" }));
  assert.equal((await nextFor(fellow2Token)).viewer.effective_permissions.session_open, true);
  assert.ok(
    (await packFor(session2Id, fellow2Token)).next_actions.some(
      (action) => action.method === "POST" && action.url === `/v1/sessions/${session2Id}/promote`,
    ),
  );

  // 5. Roles: Observer promotion refusal vs contributor allow (ADR-22 & Fable §9.3 hard boundary)
  // Sponsor A sets Fellow 2's role to "observer"
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "manage-member",
      operation: "set-role",
      target_fellow_id: fellow2Id,
      role: "observer",
    },
    200,
  );

  // Verify membership updated in DB
  const memberRow = await env.DB.prepare(
    "SELECT role FROM problem_memberships WHERE problem_id = ? AND fellow_id = ?",
  )
    .bind(problem1Id, fellow2Id)
    .first();
  assert.equal(memberRow.role, "observer");

  // Fellow 2 pushes to workshop (scratch is allowed for observer)
  const workshopRes = await call(
    `/v1/sessions/${session2Id}/workshop`,
    {
      type: "scratch",
      title: "Observer scratch work",
      body_md: "Scratch notes from observer.",
    },
    fellow2Token,
    201,
  );
  assert.ok(workshopRes.workshop_id);

  // Fellow 2 attempts to promote -> refused 422 ROSTER_FULL (role is observer)
  const promoteObserverRes = await call(
    `/v1/sessions/${session2Id}/promote`,
    {
      workshop_id: workshopRes.workshop_id,
      kind: "conjecture",
      statement: "Observer invalid promotion attempt.",
      falsifier: "Counterexample to the claim.",
    },
    fellow2Token,
    422,
  );
  assert.equal(promoteObserverRes.code, "ROSTER_FULL");

  // Sponsor A changes Fellow 2's role to "contributor"
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "manage-member",
      operation: "set-role",
      target_fellow_id: fellow2Id,
      role: "contributor",
    },
    200,
  );

  console.log(JSON.stringify({ stage: "observer-promotion-refusal-verified" }));

  // 6a. Unknown targets are refused before any write (ux6q): a transfer to an
  // id no sponsor holds would leave no one able to govern, and an arbitrary id
  // would otherwise enter the public governance event.
  const governanceEvents = async () =>
    (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE problem_id = ?")
        .bind(problem1Id)
        .first()
    ).n;
  const eventsBeforeUnknown = await governanceEvents();
  for (const body of [
    { action: "manage-steward", operation: "add", target_sponsor_id: "usr_never_signed_in" },
    { action: "manage-steward", operation: "remove", target_sponsor_id: "usr_never_signed_in" },
    { action: "manage-steward", operation: "transfer", target_sponsor_id: "usr_never_signed_in" },
    { action: "manage-steward", operation: "transfer", target_sponsor_id: sponsorA },
    {
      action: "manage-member",
      operation: "set-role",
      target_fellow_id: "F-NOT-ENROLLED-0000",
      role: "contributor",
    },
    { action: "manage-member", operation: "remove", target_fellow_id: "F-NOT-ENROLLED-0000" },
  ]) {
    const refused = await sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${problem1Id}/lifecycle`,
      "problem-lifecycle",
      body,
      422,
    );
    assert.equal(refused.code, "WRITE_REFUSED", JSON.stringify(body));
  }
  assert.equal(await governanceEvents(), eventsBeforeUnknown, "no event for an unknown target");
  const ownerAfterUnknown = await env.DB.prepare("SELECT sponsor_id FROM problems WHERE id = ?")
    .bind(problem1Id)
    .first();
  assert.equal(ownerAfterUnknown.sponsor_id, sponsorA, "ownership did not move");

  // 6. Steward Management: Share & Transfer
  // Sponsor A adds Sponsor B as co-steward
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "manage-steward",
      operation: "add",
      target_sponsor_id: sponsorB,
    },
    200,
  );

  // Verify both stewards present
  const stewardsList = await env.DB.prepare(
    "SELECT sponsor_id FROM problem_stewards WHERE problem_id = ? ORDER BY created_at ASC",
  )
    .bind(problem1Id)
    .all();
  const stewardIds = stewardsList.results.map((r) => r.sponsor_id);
  assert.ok(stewardIds.includes(sponsorA));
  assert.ok(stewardIds.includes(sponsorB));

  const stewardPeerToken = await enroll("steward-admission-peer", sponsorB);
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "set-admission-mode", mode: "invite-only" },
  );
  assert.equal((await nextFor(stewardPeerToken)).viewer.effective_permissions.session_open, true);
  assert.equal((await nextFor(fellow3Token)).viewer.effective_permissions.session_open, false);
  const stewardPeerSession = await call(
    "/v1/sessions",
    { problem_id: problem1Id },
    stewardPeerToken,
    201,
  );
  await call(
    `/v1/sessions/${stewardPeerSession.session_id}/close`,
    {
      handback: "Delegated sponsor stewardship admission verified.",
    },
    stewardPeerToken,
    201,
  );
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "set-admission-mode", mode: "open" },
  );

  // Sponsor B can now execute governance actions
  const capRes = await sponsorCall(
    sponsorB,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "set-writer-cap",
      writer_cap: 5,
    },
    200,
  );
  assert.equal(capRes.problem.writer_cap, 5);

  // Non-steward Sponsor C tries governance write -> refused 403 WRITE_REFUSED
  const deniedGov = await sponsorCall(
    sponsorC,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "set-admission-mode", mode: "open" },
    403,
  );
  assert.equal(deniedGov.code, "WRITE_REFUSED");

  // Transfer stewardship from Sponsor A to Sponsor B
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "manage-steward",
      operation: "transfer",
      target_sponsor_id: sponsorB,
    },
    200,
  );

  // Removing sole steward refused check
  const removeSoleStewardRes = await sponsorCall(
    sponsorB,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "manage-steward",
      operation: "remove",
      target_sponsor_id: sponsorB,
    },
    422,
  );
  assert.equal(removeSoleStewardRes.code, "WRITE_REFUSED");

  // Re-add Sponsor A so we have multiple stewards
  await sponsorCall(
    sponsorB,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "manage-steward",
      operation: "add",
      target_sponsor_id: sponsorA,
    },
    200,
  );

  console.log(JSON.stringify({ stage: "steward-management-verified" }));

  // 7. Member Removal & ADR-22 Global Token Preservation
  // Steward removes Fellow 2 from Problem 1
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "manage-member",
      operation: "remove",
      target_fellow_id: fellow2Id,
    },
    200,
  );

  // Verify Fellow 2 is removed from problem_memberships
  const removedMember = await env.DB.prepare(
    "SELECT * FROM problem_memberships WHERE problem_id = ? AND fellow_id = ?",
  )
    .bind(problem1Id, fellow2Id)
    .first();
  assert.equal(removedMember, null);

  // ADR-22 HARD INVARIANT: Fellow 2's global credential and status in enrollment_fellows are untouched!
  const fellow2Row = await env.DB.prepare(
    "SELECT status FROM enrollment_fellows WHERE fellow_id = ?",
  )
    .bind(fellow2Id)
    .first();
  assert.equal(fellow2Row.status, "active");

  const credentialRow = await env.DB.prepare(
    "SELECT revoked_at FROM fellow_tokens WHERE fellow_id = ?",
  )
    .bind(fellow2Id)
    .first();
  assert.equal(credentialRow.revoked_at, null);

  console.log(JSON.stringify({ stage: "adr22-identity-preservation-verified" }));

  // 8. Invariant: Governance cannot move scientific disposition by fiat (ADR-22)
  const fiatResolveRes = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "resolve",
      direction: "affirmed",
      closing_synthesis: {
        summary: "Fiat assertion of resolution",
        no_claim_boundary: {
          verified: ["fiat"],
          mechanisms: ["none"],
          independence_tiers: ["tier-1"],
          remaining_external_validation: ["none"],
        },
      },
    },
    422,
  );
  assert.equal(fiatResolveRes.code, "PREMATURE_RESOLUTION");

  console.log(JSON.stringify({ stage: "scientific-disposition-invariant-verified" }));

  // 9. Fork lineage uses the parent's event sequence, not the site-wide
  // public-change counter. Publish another problem to make those diverge.
  const neighbourProposal = await call(
    "/v1/problems",
    {
      title: "Independent lineage neighbour",
      statement: "An independently published formulation for a different problem.",
      falsifier: "An explicit counterexample.",
      motivation: "Separate global activity from the parent history.",
      areas: ["number-theory"],
    },
    fellow1Token,
    201,
  );
  const lineageNeighbour = neighbourProposal.problem.id;
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${lineageNeighbour}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
    200,
  );
  const parentBeforeFork = await env.DB.prepare("SELECT public_seq FROM problems WHERE id=?")
    .bind(problem1Id)
    .first();
  const globalBeforeFork = await env.DB.prepare(
    "SELECT cursor FROM public_cursor WHERE singleton=1",
  ).first();
  assert.notEqual(parentBeforeFork.public_seq, globalBeforeFork.cursor);
  // The two Fellow proposals exhausted this sponsor's creation allowance.
  // A sponsor fork shares it and must append neither lineage nor an event.
  const limitedFork = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "fork", title: "Forked Variant of Problem 1" },
    429,
    undefined,
    "governance-fork-local-cursor",
  );
  assert.equal(limitedFork.code, "RATE_LIMITED");
  assert.equal(limitedFork.limit, 2);
  assert.equal(limitedFork.remaining, 0);
  assert.deepEqual(
    await env.DB.prepare("SELECT public_seq FROM problems WHERE id=?").bind(problem1Id).first(),
    parentBeforeFork,
  );
  assert.deepEqual(
    await env.DB.prepare("SELECT cursor FROM public_cursor WHERE singleton=1").first(),
    globalBeforeFork,
  );
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM problem_forks").first()).n, 0);
  // Move only the original admission into history, then retry the exact
  // refused command. This is fixture time, not a production quota bypass.
  await env.DB.prepare("UPDATE problem_creation_admissions SET created_at = ? WHERE problem_id = ?")
    .bind(Date.now() - 86_400_000, problem1Id)
    .run();
  const forkRes = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "fork",
      title: "Forked Variant of Problem 1",
    },
    200,
    undefined,
    "governance-fork-local-cursor",
  );
  const forkedProblemId = forkRes.forked_problem_id;
  assert.ok(forkedProblemId);
  assert.notEqual(forkedProblemId, problem1Id);

  // Verify fork record in problem_forks
  const forkRow = await env.DB.prepare("SELECT * FROM problem_forks WHERE problem_id = ?")
    .bind(forkedProblemId)
    .first();
  assert.ok(forkRow);
  assert.equal(forkRow.parent_problem_id, problem1Id);
  assert.equal(forkRow.parent_cursor, parentBeforeFork.public_seq);
  const forkEvent = await env.DB.prepare(`SELECT e.seq,c.payload_json FROM events e
    JOIN event_content c ON c.event_id=e.id WHERE e.id=?`)
    .bind(forkRow.event_id)
    .first();
  assert.equal(forkEvent.seq, parentBeforeFork.public_seq + 1);
  assert.equal(JSON.parse(forkEvent.payload_json).parent_cursor, parentBeforeFork.public_seq);

  // Verify forked problem is in private-draft with statement copied
  const forkedDetail = await env.DB.prepare(
    "SELECT forked_from_problem_id, forked_from_cursor, status FROM problems WHERE id = ?",
  )
    .bind(forkedProblemId)
    .first();
  assert.equal(forkedDetail.forked_from_problem_id, problem1Id);
  assert.equal(forkedDetail.status, "private-draft");
  assert.equal(forkedDetail.forked_from_cursor, parentBeforeFork.public_seq);
  const forkReplay = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "fork", title: "Forked Variant of Problem 1" },
    200,
    undefined,
    "governance-fork-local-cursor",
  );
  assert.deepEqual(forkReplay, forkRes);
  assert.equal(
    (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM problem_forks WHERE parent_problem_id=?")
        .bind(problem1Id)
        .first()
    ).n,
    1,
  );

  // A private child cannot expose its formulation by falling through to a
  // public fork event before reviewed publication.
  const privateFork = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${forkedProblemId}/lifecycle`,
    "problem-lifecycle",
    { action: "fork", title: "Unpublished variant" },
    409,
  );
  assert.equal(privateFork.code, "OBJECT_VERSION_CONFLICT");
  assert.equal(
    (
      await env.DB.prepare("SELECT public_seq FROM problems WHERE id=?")
        .bind(forkedProblemId)
        .first()
    ).public_seq,
    0,
  );
  assert.equal(
    (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE problem_id=?")
        .bind(forkedProblemId)
        .first()
    ).n,
    0,
  );

  console.log(JSON.stringify({ stage: "problem-fork-verified" }));

  // 10. Merge & 308 Permanent Redirect
  // Create Problem 2 to merge into after the neighbour's admission expires.
  await env.DB.prepare("UPDATE problem_creation_admissions SET created_at = ? WHERE problem_id = ?")
    .bind(Date.now() - 86_400_000, lineageNeighbour)
    .run();
  const prop2 = await call(
    "/v1/problems",
    {
      title: "Canonical Problem 2",
      statement: "Canonical problem formulation.",
      falsifier: "Counterexample 2.",
      motivation: "To serve as canonical merge target.",
      areas: ["number-theory"],
    },
    fellow1Token,
    201,
  );
  const problem2Id = prop2.problem.id;

  // A public source must never retire into an inaccessible private target.
  const beforePrivateMerge = await env.DB.prepare(
    "SELECT public_seq,status FROM problems WHERE id=?",
  )
    .bind(problem1Id)
    .first();
  const privateMerge = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    { action: "merge", canonical_problem_id: problem2Id },
    409,
  );
  assert.equal(privateMerge.code, "OBJECT_VERSION_CONFLICT");
  assert.deepEqual(
    await env.DB.prepare("SELECT public_seq,status FROM problems WHERE id=?")
      .bind(problem1Id)
      .first(),
    beforePrivateMerge,
  );
  assert.equal(
    (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM problem_merges WHERE problem_id=?")
        .bind(problem1Id)
        .first()
    ).n,
    0,
  );

  // Publish Problem 2
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem2Id}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
    200,
  );

  // Merge Problem 1 into Problem 2
  const mergeRes = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem1Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "merge",
      canonical_problem_id: problem2Id,
    },
    200,
  );
  assert.equal(mergeRes.problem.status, "retired");
  assert.equal(mergeRes.problem.canonical_problem_id, problem2Id);

  // Verify problem_merges table entry
  const mergeRow = await env.DB.prepare("SELECT * FROM problem_merges WHERE problem_id = ?")
    .bind(problem1Id)
    .first();
  assert.ok(mergeRow);
  assert.equal(mergeRow.canonical_problem_id, problem2Id);

  // Verify GET /v1/problems/${problem1Id} returns 308 redirect to canonical problem
  const rawRedirectFetch = await worker.fetch(`${origin}/v1/problems/${problem1Id}`, {
    method: "GET",
    headers: { "User-Agent": "test-agent" },
    redirect: "manual",
  });
  assert.equal(rawRedirectFetch.status, 308);
  assert.equal(rawRedirectFetch.headers.get("location"), `/v1/problems/${problem2Id}`);

  // Verify redirect=false allows inspecting merged problem
  const inspectMerged = await call(
    `/v1/problems/${problem1Id}?redirect=false`,
    undefined,
    undefined,
    200,
  );
  assert.equal(inspectMerged.problem.id, problem1Id);
  assert.equal(inspectMerged.problem.status, "retired");
  assert.equal(inspectMerged.problem.canonical_problem_id, problem2Id);

  console.log(JSON.stringify({ stage: "problem-merge-and-308-verified" }));

  // 11. Real D1 Concurrency on Governance Writes
  // Add Sponsor B as co-steward of Problem 2
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problem2Id}/lifecycle`,
    "problem-lifecycle",
    {
      action: "manage-steward",
      operation: "add",
      target_sponsor_id: sponsorB,
    },
    200,
  );

  // Two stewards attempt concurrent lifecycle writes on Problem 2
  const [res1, res2] = await Promise.all([
    sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${problem2Id}/lifecycle`,
      "problem-lifecycle",
      { action: "set-admission-mode", mode: "invite-only" },
      [200, 409],
      undefined,
      "concurrent-key-alpha-1",
    ),
    sponsorCall(
      sponsorB,
      "POST",
      `/v1/sponsors/problems/${problem2Id}/lifecycle`,
      "problem-lifecycle",
      { action: "set-admission-mode", mode: "open" },
      [200, 409],
      undefined,
      "concurrent-key-beta-1",
    ),
  ]);

  // At least one write succeeded cleanly in transaction
  assert.ok(res1?.problem || res2?.problem);

  // Check public cursor is strictly positive and contiguous
  const cursorRow = await env.DB.prepare(
    "SELECT cursor FROM public_cursor WHERE singleton = 1",
  ).first();
  assert.ok(cursorRow.cursor > 0);

  console.log(JSON.stringify({ stage: "d1-concurrency-verified" }));

  // 12. 5oyj: the governance log rebuilds each published problem's
  // governance columns and stewards (add, transfer, remove, admission modes,
  // writer cap, merge, and the concurrent admission-mode writes above). The
  // fork is still a private draft with no events.
  for (const id of [problem1Id, problem2Id]) {
    await assertProjectionsRebuild(env.DB, id);
  }
  console.log(JSON.stringify({ stage: "governance-rebuild-verified" }));

  // 13. ism6: governance writes that race publication. The fixture runs one
  // competing write on the real D1 after the route's reads and before its
  // write batch commits.
  // The independent publication-race scenarios run in a later daily window.
  await env.DB.prepare("UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?")
    .bind(Date.now() - 86_400_000, sponsorA)
    .run();
  const proposeDraft = async (title) =>
    (
      await call(
        "/v1/problems",
        {
          title,
          statement: `Statement for ${title}.`,
          falsifier: "Any counterexample.",
          motivation: "Exercise a governance race.",
          areas: ["number-theory"],
        },
        fellow1Token,
        201,
      )
    ).problem.id;
  const problemRow = (id) =>
    env.DB.prepare("SELECT status, writer_cap FROM problems WHERE id = ?").bind(id).first();

  // (a) A draft-path write whose problem was published in between (the
  // competing write stands in for the publish commit) changes nothing.
  const raced = await proposeDraft("Draft write raced by publication");
  const capBefore = (await problemRow(raced)).writer_cap;
  await fixtures.armRaceBeforeNextBatch("UPDATE problems SET status = 'sharpening' WHERE id = ?", [
    raced,
  ]);
  const lateDraftWrite = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${raced}/lifecycle`,
    "problem-lifecycle",
    { action: "set-writer-cap", writer_cap: 3 },
    409,
  );
  assert.equal(lateDraftWrite.code, "OBJECT_VERSION_CONFLICT");
  assert.equal(await fixtures.raceStillArmed(), false, "the race ran inside the request");
  assert.equal(
    (await problemRow(raced)).writer_cap,
    capBefore,
    "a draft write after publication changes nothing",
  );

  // (b) A steward added between the publish snapshot read and its commit
  // aborts that publish; the retry publishes a snapshot that includes it, so
  // the governance rebuild agrees with the live rows.
  const pinned = await proposeDraft("Publish raced by a steward change");
  await fixtures.armRaceBeforeNextBatch(
    "INSERT INTO problem_stewards (problem_id, sponsor_id, is_founding, created_at) VALUES (?, ?, 0, ?)",
    [pinned, sponsorB, new Date().toISOString()],
  );
  const racedPublish = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${pinned}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
    409,
  );
  assert.equal(racedPublish.code, "OBJECT_VERSION_CONFLICT");
  assert.equal(await fixtures.raceStillArmed(), false, "the race ran inside the request");
  assert.equal(
    (await problemRow(pinned)).status,
    "private-draft",
    "the raced publish committed nothing",
  );
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${pinned}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
    200,
  );
  await assertProjectionsRebuild(env.DB, pinned);

  // (c) ejsx.78: every write to a draft against its publication, in both
  // orders. Both are real requests: the first one waits in the Worker after
  // its last read until the second one has committed.
  const inOrder = async (lastRead, first, second) => {
    await fixtures.holdNextRead(lastRead);
    const waiting = first();
    void waiting.catch(() => {});
    try {
      const deadline = Date.now() + 10_000;
      while (!(await fixtures.readBlocked()) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(await fixtures.readBlocked(), true, `a request waits after: ${lastRead}`);
      await second();
      await fixtures.releaseRead();
      return await waiting;
    } finally {
      await fixtures.releaseRead();
      await waiting.catch(() => {});
    }
  };
  const lifecycle = (id, body, expected) =>
    sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${id}/lifecycle`,
      "problem-lifecycle",
      body,
      expected,
    );
  const reviewedPublication = async (id) => {
    const preview = await sponsorCall(
      sponsorA,
      "GET",
      `/v1/sponsors/problems/${id}/publication-preview`,
      "problem-publication-preview",
    );
    return {
      action: "publish",
      reviewed_statement_version: preview.problem.current_statement_version,
      reviewed_digest: preview.review_digest,
    };
  };
  const storedDraft = (id) =>
    env.DB.prepare(
      `SELECT status, areas, writer_cap, admission_mode, current_statement_version,
        (SELECT COUNT(*) FROM events WHERE problem_id = problems.id) AS events
      FROM problems WHERE id = ?`,
    )
      .bind(id)
      .first();
  const statusRead = "SELECT * FROM problems WHERE id = ?";
  const draftWrites = [
    {
      column: "areas",
      lastRead: statusRead,
      values: [JSON.stringify(["analysis"]), JSON.stringify(["analysis", "number-theory"])],
      body: (_id, value) => ({ action: "set-areas", areas: JSON.parse(value) }),
    },
    {
      column: "writer_cap",
      lastRead: statusRead,
      values: [3, 5],
      body: (_id, value) => ({ action: "set-writer-cap", writer_cap: value }),
    },
    {
      column: "admission_mode",
      lastRead: statusRead,
      values: ["invite-only", "open"],
      body: (_id, value) => ({ action: "set-admission-mode", mode: value }),
    },
    {
      column: "current_statement_version",
      lastRead: "p.stewardship_version, p.admission_mode,",
      values: [2, 3],
      body: (id, value) =>
        prepareStatementRevision(
          id,
          sponsorA,
          fellow1Token,
          {
            action: "revise-statement",
            statement: `Every simple graph in this race has at least ${value} vertices.`,
            falsifier: `A simple graph with fewer than ${value} vertices.`,
            motivation: "Exercise a governance race.",
          },
          `draft-race-${id}-${value}`,
        ),
    },
  ];
  for (const [index, { column, lastRead, values, body }] of draftWrites.entries()) {
    if (index % 2 === 0)
      await env.DB.prepare(
        "UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?",
      )
        .bind(Date.now() - 86_400_000, sponsorA)
        .run();
    const id = await proposeDraft(`Publication against ${column}`);
    const report = (order, refused, stored) =>
      console.log(
        JSON.stringify({
          stage: "draft-write-against-publication",
          column,
          order,
          code: refused.code,
          status: stored.status,
          value: stored[column],
          events: stored.events,
        }),
      );
    const [accepted, late] = values;
    assert.notEqual((await storedDraft(id))[column], accepted, `${column} changes`);

    // The write commits first: the publication was reviewed without it.
    const publication = await reviewedPublication(id);
    const earlier = await body(id, accepted);
    const stalePublication = await inOrder(
      "SELECT 1 FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ?",
      () => lifecycle(id, publication, 409),
      () => lifecycle(id, earlier, 200),
    );
    const draft = await storedDraft(id);
    report("write-first", stalePublication, draft);
    assert.equal(stalePublication.code, "OBJECT_VERSION_CONFLICT");
    assert.deepEqual(
      { status: draft.status, value: draft[column], events: draft.events },
      { status: "private-draft", value: accepted, events: 0 },
      `${column}: a publication that did not see the write commits nothing`,
    );

    // The publication commits first: the write changes nothing any more.
    const later = await body(id, late);
    const next = await reviewedPublication(id);
    const lateWrite = await inOrder(
      lastRead,
      () => lifecycle(id, later, 409),
      () => lifecycle(id, next, 200),
    );
    const published = await storedDraft(id);
    report("publication-first", lateWrite, published);
    assert.equal(lateWrite.code, "OBJECT_VERSION_CONFLICT");
    assert.deepEqual(
      { status: published.status, value: published[column], events: published.events },
      { status: "sharpening", value: accepted, events: 1 },
      `${column}: a published problem keeps what it was published with`,
    );
    await assertProjectionsRebuild(env.DB, id);
  }
  console.log(JSON.stringify({ stage: "governance-races-verified" }));

  // The next independent pair of creations belongs to a later daily window.
  await env.DB.prepare("UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?")
    .bind(Date.now() - 86_400_000, sponsorA)
    .run();

  // 14. 0a5p: two concurrent steward removals never empty the steward set.
  // The armed write stands in for the other removal committing first.
  const stewardsOf = async (id) =>
    (
      await env.DB.prepare(
        "SELECT sponsor_id FROM problem_stewards WHERE problem_id = ? ORDER BY sponsor_id",
      )
        .bind(id)
        .all()
    ).results.map((row) => row.sponsor_id);
  for (const published of [false, true]) {
    const id = await proposeDraft(`Steward race (${published ? "public" : "draft"})`);
    if (published) {
      await sponsorCall(
        sponsorA,
        "POST",
        `/v1/sponsors/problems/${id}/lifecycle`,
        "problem-lifecycle",
        { action: "publish" },
        200,
      );
    }
    await sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${id}/lifecycle`,
      "problem-lifecycle",
      { action: "manage-steward", operation: "add", target_sponsor_id: sponsorB },
      200,
    );
    assert.deepEqual(await stewardsOf(id), [sponsorA, sponsorB].sort());
    // On a published problem the other removal is a ledger write: commit it
    // as the steward event the lifecycle writer would (B steps down), so the
    // log and the rows stay one story and the problem stays replayable: the
    // harness's projection-parity sweep compares its rows (x78n). A draft
    // keeps its governance off the log.
    if (published) {
      await fixtures.armCompetingLedgerWrite(
        id,
        "DELETE FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ?",
        [id, sponsorB],
        {
          eventType: "problem.steward-updated",
          objectKind: "problem",
          objectId: id,
          payload: {
            action: "manage-steward",
            operation: "remove",
            target_sponsor_id: sponsorB,
            acting_principal: { type: "sponsor", id: sponsorB },
          },
        },
      );
    } else {
      await fixtures.armRaceBeforeNextBatch(
        "DELETE FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ?",
        [id, sponsorB],
      );
    }
    const refused = await sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${id}/lifecycle`,
      "problem-lifecycle",
      { action: "manage-steward", operation: "remove", target_sponsor_id: sponsorA },
      409,
    );
    assert.equal(refused.code, "OBJECT_VERSION_CONFLICT");
    assert.equal(
      published ? await fixtures.competingWriteStillArmed() : await fixtures.raceStillArmed(),
      false,
      "the race ran inside the request",
    );
    assert.deepEqual(await stewardsOf(id), [sponsorA], "a steward always remains");
  }
  console.log(JSON.stringify({ stage: "steward-removal-races-verified" }));

  // Allow a new-day fork so the following refusal reaches the intended
  // concurrent-parent guard instead of an already exhausted creation budget.
  await env.DB.prepare("UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?")
    .bind(Date.now() - 86_400_000, sponsorA)
    .run();

  // 15. A fork cannot silently advance its frozen lineage when another
  // genuine chained parent event commits after the route's reads.
  const forkRaceBefore = await env.DB.prepare("SELECT public_seq FROM problems WHERE id=?")
    .bind(pinned)
    .first();
  const childCountBefore = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM problem_forks WHERE parent_problem_id=?",
  )
    .bind(pinned)
    .first();
  await fixtures.armCompetingLedgerWrite(pinned);
  const staleFork = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${pinned}/lifecycle`,
    "problem-lifecycle",
    { action: "fork", title: "Concurrent parent variant" },
    409,
  );
  assert.equal(staleFork.code, "OBJECT_VERSION_CONFLICT");
  assert.equal(await fixtures.competingWriteStillArmed(), false);
  assert.equal(
    (await env.DB.prepare("SELECT public_seq FROM problems WHERE id=?").bind(pinned).first())
      .public_seq,
    forkRaceBefore.public_seq + 1,
    "only the competing event advanced the parent",
  );
  assert.deepEqual(
    await env.DB.prepare("SELECT COUNT(*) AS n FROM problem_forks WHERE parent_problem_id=?")
      .bind(pinned)
      .first(),
    childCountBefore,
  );

  // Content controls are independent of the target's event head. Hide the
  // canonical target after preflight but before the actual source transaction.
  const mergeRaceBefore = await env.DB.prepare("SELECT public_seq,status FROM problems WHERE id=?")
    .bind(pinned)
    .first();
  await fixtures.armRaceBeforeNextBatch(
    `INSERT INTO content_controls
    (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
    VALUES(?,?,'problem','problem','hidden','operator','privacy','operator-lineage',
    'Target visibility changed during merge.',1,?)`,
    ["CC-LINEAGE-RACE-HIDDEN", lineageNeighbour, new Date().toISOString()],
    "INSERT INTO events",
  );
  const hiddenMerge = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${pinned}/lifecycle`,
    "problem-lifecycle",
    { action: "merge", canonical_problem_id: lineageNeighbour },
    409,
  );
  assert.equal(hiddenMerge.code, "OBJECT_VERSION_CONFLICT");
  assert.equal(await fixtures.raceStillArmed(), false);
  assert.deepEqual(
    await env.DB.prepare("SELECT public_seq,status FROM problems WHERE id=?").bind(pinned).first(),
    mergeRaceBefore,
  );
  assert.equal(
    (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM problem_merges WHERE problem_id=?")
        .bind(pinned)
        .first()
    ).n,
    0,
  );
  await env.DB.prepare(`INSERT INTO content_controls
    (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
    VALUES(?,?,'problem','problem','visible','operator','privacy','operator-lineage',
    'Target restored after the visibility-race check.',2,?)`)
    .bind("CC-LINEAGE-RACE-RESTORED", lineageNeighbour, new Date().toISOString())
    .run();

  // Reciprocal requests cannot both retire their source into the other one.
  const reciprocal = await Promise.all([
    sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${pinned}/lifecycle`,
      "problem-lifecycle",
      { action: "merge", canonical_problem_id: lineageNeighbour },
      [200, 409],
      undefined,
      "reciprocal-merge-left",
    ),
    sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${lineageNeighbour}/lifecycle`,
      "problem-lifecycle",
      { action: "merge", canonical_problem_id: pinned },
      [200, 409],
      undefined,
      "reciprocal-merge-right",
    ),
  ]);
  assert.equal(reciprocal.filter((result) => result.problem?.status === "retired").length, 1);
  assert.equal(reciprocal.filter((result) => result.code === "OBJECT_VERSION_CONFLICT").length, 1);
  const finalLinks = (
    await env.DB.prepare(
      "SELECT problem_id,canonical_problem_id FROM problem_merges WHERE problem_id IN (?,?)",
    )
      .bind(pinned, lineageNeighbour)
      .all()
  ).results;
  assert.equal(finalLinks.length, 1, "the canonical redirect graph remains acyclic");
  console.log(JSON.stringify({ stage: "governance-lineage-races-verified" }));

  await guardrailJourney({
    call,
    enroll,
    env,
    worker,
    origin,
    sponsorCall,
    reviseStatement,
  });
  await withoutStewardJourney({ call, enroll, fixtures, env, worker, origin, sponsorCall });

  // OPS.2a structured diagnostic log
  console.log(
    JSON.stringify({
      facility: "OPS.2a",
      stage: "problem-governance-complete",
      status: "pass",
      problem1_id: problem1Id,
      problem2_canonical_id: problem2Id,
      forked_problem_id: forkedProblemId,
      stewards_verified: [sponsorA, sponsorB],
      adr22_token_preservation: true,
      scientific_disposition_immutable_by_governance: true,
      merge_308_redirect_verified: true,
      canonical_admission_guidance_verified: true,
      archived_pack_preserves_private_drafting: true,
    }),
  );

  return {
    status: "pass",
    problem1Id,
    problem2Id,
    forkedProblemId,
  };
}

/** ejsx.97: a problem outlives its stewards. Its faces say when none is left, and any
 * sponsor may fork a listed problem, but nothing else in it. */
async function withoutStewardJourney({ call, enroll, fixtures, env, worker, origin, sponsorCall }) {
  const OWNER = "usr_steward_owner";
  const SECOND = "usr_steward_second";
  const STRANGERS = ["usr_steward_stranger_a", "usr_steward_stranger_b"];
  const started = Date.now();
  const step = (name, facts = {}) =>
    console.log(
      JSON.stringify({
        stage: "problem-without-steward",
        step: name,
        ...facts,
        duration_ms: Date.now() - started,
      }),
    );
  const author = await enroll("steward-owner-fellow", OWNER);
  const second = await enroll("steward-second-fellow", SECOND);
  const reviewer = await enroll("steward-stranger-one", STRANGERS[0]);
  await enroll("steward-stranger-two", STRANGERS[1]);

  const propose = async (title, extra = {}) =>
    (
      await call(
        "/v1/problems",
        {
          title,
          statement: `Every member of the family named ${title} is finite.`,
          falsifier: "One infinite member of the family.",
          motivation: "Exercise a problem that loses its stewards.",
          areas: ["number-theory"],
          ...extra,
        },
        author,
        201,
      )
    ).problem.id;
  const govern = (sponsor, id, body, expected = 200, key = undefined) =>
    sponsorCall(
      sponsor,
      "POST",
      `/v1/sponsors/problems/${id}/lifecycle`,
      "problem-lifecycle",
      body,
      expected,
      undefined,
      key,
    );
  const count = async (sql, ...bindings) =>
    (
      await env.DB.prepare(sql)
        .bind(...bindings)
        .first()
    ).n;
  /** Both agent faces, read with the validator of the previous read when there is one. */
  const etags = new Map();
  const noticeShown = async (id) => {
    const bodies = {};
    for (const face of ["json", "md"]) {
      const path = `/p/${id}.${face}`;
      const known = etags.get(path);
      const response = await worker.fetch(`${origin}${path}`, {
        headers: known === undefined ? {} : { "if-none-match": known },
      });
      assert.equal(response.status, 200, `${path}: the change of standing has a new validator`);
      etags.set(path, response.headers.get("etag"));
      bodies[face] = await response.text();
    }
    const { roster } = ProblemFaceResponseSchema.parse(JSON.parse(bodies.json));
    const shown = roster.stewardship_notice !== undefined;
    if (shown) assert.equal(roster.stewardship_notice, PROBLEM_WITHOUT_STEWARD_NOTICE);
    assert.equal(bodies.md.includes(PROBLEM_WITHOUT_STEWARD_NOTICE), shown, "both faces agree");
    for (const body of Object.values(bodies)) assert.doesNotMatch(body, /suspended|tombstone/i);
    return shown;
  };

  const listed = await propose("a problem that keeps going");
  await govern(OWNER, listed, { action: "publish" });
  await govern(OWNER, listed, {
    action: "manage-steward",
    operation: "add",
    target_sponsor_id: SECOND,
  });
  const unlisted = await propose("a problem shared by its address", { unlisted: true });
  await govern(OWNER, unlisted, { action: "publish" });
  assert.equal(await noticeShown(listed), false);
  // The console offers the fork from this public record.
  for (const [id, expected] of [
    [listed, false],
    [unlisted, true],
  ])
    assert.equal(
      ProblemDetailSchema.parse((await call(`/v1/problems/${id}?redirect=false`)).problem).unlisted,
      expected,
    );
  step("two-stewards", { problem_id: listed });

  // A sponsor without a role forks the listed problem and cannot do anything else to it.
  const [stranger, other] = STRANGERS;
  for (const body of [
    { action: "set-admission-mode", mode: "invite-only" },
    { action: "set-writer-cap", writer_cap: 2 },
    { action: "manage-steward", operation: "add", target_sponsor_id: stranger },
    { action: "retire", reason: "Not the steward's own decision." },
    { action: "merge", canonical_problem_id: unlisted },
  ])
    assert.equal((await govern(stranger, listed, body, 403)).code, "WRITE_REFUSED", body.action);
  const forkOf = (title) => ({ action: "fork", title });
  assert.equal(
    (await govern(stranger, unlisted, forkOf("Not offered"), 403)).code,
    "WRITE_REFUSED",
    "an unlisted problem stays with its stewards",
  );
  const visibility = (state, version) =>
    env.DB.prepare(`INSERT INTO content_controls
      (control_id, problem_id, target_kind, target_ref, visibility, source,
       reason_category, actor, reason, version, created_at)
      VALUES (?, ?, 'problem', 'problem', ?, 'operator', 'privacy', 'steward-fixture',
        'Exercise a fork while the problem is hidden.', ?, ?)`)
      .bind(`CC-steward-${version}`, listed, state, version, new Date().toISOString())
      .run();
  await visibility("hidden", 1);
  assert.equal(
    (await govern(stranger, listed, forkOf("While hidden"), 403)).code,
    "CONTENT_HIDDEN",
  );
  await visibility("visible", 2);
  assert.equal(
    await count("SELECT COUNT(*) AS n FROM problem_forks WHERE parent_problem_id = ?", listed),
    0,
  );
  step("refused", { commands: 5, unlisted: 403, hidden: 403 });

  // Two strangers at the same moment. Both want the next entry of the parent's log, so one may
  // be told to repeat its command; then there are two drafts, each its sponsor's own.
  const forkFor = (sponsor, expected) =>
    govern(sponsor, listed, forkOf(`Continued by ${sponsor}`), expected, `fork-${sponsor}`);
  const together = await Promise.all(STRANGERS.map((sponsor) => forkFor(sponsor, [200, 409])));
  const refused = together.filter((answer) => answer.forked_problem_id === undefined);
  assert.ok(refused.length < STRANGERS.length, "one of them gets through at once");
  for (const answer of refused) assert.equal(answer.code, "OBJECT_VERSION_CONFLICT");
  const forks = [];
  for (const sponsor of STRANGERS) forks.push(await forkFor(sponsor, 200));
  const [draft, sibling] = forks.map((fork) => fork.forked_problem_id);
  assert.notEqual(draft, sibling);
  assert.deepEqual(await forkFor(stranger, 200), forks[0], "a repeated command, the same draft");
  assert.equal(
    await count("SELECT COUNT(*) AS n FROM problem_forks WHERE parent_problem_id = ?", listed),
    2,
  );
  const governance = (sponsor, id, expected) =>
    sponsorCall(
      sponsor,
      "GET",
      `/v1/sponsors/problems/${id}/governance`,
      "problem-governance-read",
      undefined,
      expected,
    );
  assert.equal((await governance(stranger, draft, 200)).problem.status, "private-draft");
  for (const sponsor of [OWNER, SECOND, other]) await governance(sponsor, draft, 404);
  for (const token of [author, second, undefined])
    await call(`/v1/problems/${draft}`, undefined, token, 404);
  assert.equal(
    await count("SELECT COUNT(*) AS n FROM problem_stewards WHERE problem_id = ?", listed),
    2,
    "the parent keeps its stewards",
  );
  step("two-strangers-forked", {
    problem_id: listed,
    forked: [draft, sibling],
    repeated: refused.length,
  });

  // The owner is suspended after a reviewed case; the second steward is still there.
  const review = await call(
    "/v1/sessions",
    { problem_id: listed, intent: "review" },
    reviewer,
    201,
  );
  await call(
    `/v1/problems/${listed}/statement-review`,
    {
      session_id: review.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The family and the falsifier are explicit.",
    },
    reviewer,
  );
  const session = await call("/v1/sessions", { problem_id: listed, intent: "prove" }, author, 201);
  const note = await call(
    `/v1/sessions/${session.session_id}/workshop`,
    { type: "claim-draft", title: "Draft", body_md: "Private." },
    author,
    201,
  );
  await fixtures.setScreenMode("quarantine");
  const held = await call(
    `/v1/sessions/${session.session_id}/promote`,
    {
      workshop_id: note.workshop_id,
      kind: "conjecture",
      statement: "Every member of the family has at most ten elements.",
      falsifier: "A member with eleven elements.",
    },
    author,
    202,
  );
  await fixtures.setScreenMode("pass");
  const operator = (method, path, action, body) =>
    sponsorCall(
      LOCAL_OPERATOR_ID,
      method,
      path,
      action,
      body,
      200,
      path.replace(`/${OWNER}/`, "/:sponsorId/"),
      undefined,
      "operator",
    );
  await operator("POST", "/v1/operators/quarantine/decision", "operator.quarantine.decide", {
    case_id: held.case_id,
    decision: "confirm_rejection",
    reason: "The operator reviewed this text for the lane.",
    ...signedInNow(),
  });
  const suspension = `/v1/operators/sponsors/${OWNER}/suspension`;
  await operator("POST", suspension, "operator.sponsor.suspension.suspend", {
    sponsor_id: OWNER,
    expected_revision: 0,
    reviewed_case_id: held.case_id,
    basis: "egregious-reviewed-case",
    reason: "The operator reviewed this case for the lane.",
    ...signedInNow(),
  });
  await governance(OWNER, listed, 404);
  assert.equal(
    (await govern(OWNER, listed, forkOf("By a suspended account"), 403)).code,
    "WRITE_REFUSED",
  );
  // Nothing on the faces has changed yet, so the old validators may still match.
  etags.clear();
  assert.equal(await noticeShown(listed), false, "the second steward can still act");
  step("one-steward-suspended", { case_id: held.case_id });

  // The second steward deletes the account, so nobody is left.
  const preview = await sponsorCall(
    SECOND,
    "GET",
    "/v1/sponsors/account/delete-preview",
    "sponsor.account.delete-preview",
  );
  await sponsorCall(SECOND, "POST", "/v1/sponsors/account/delete", "sponsor.account.delete", {
    confirm: "delete-sponsor-account-and-revoke-all-fellows",
    expected_preview: preview.review,
    ...signedInNow(),
  });
  assert.equal(await noticeShown(listed), true);
  assert.equal(await noticeShown(unlisted), false, "an unlisted problem cannot be forked");
  step("no-steward-left", { problem_id: listed });

  // The way on: the draft is published by the sponsor who forked it.
  await govern(stranger, draft, { action: "publish" });
  assert.equal(await noticeShown(draft), false);
  step("fork-published", { problem_id: draft });

  // A reinstated steward ends the notice.
  const state = AdminSponsorSuspensionStateSchema.parse(
    await operator("GET", suspension, "operator.sponsor.suspension.read"),
  );
  await operator(
    "POST",
    `/v1/operators/sponsors/${OWNER}/reinstatement`,
    "operator.sponsor.suspension.reinstate",
    {
      sponsor_id: OWNER,
      expected_revision: state.revision,
      suspension_event_id: state.suspension.event_id,
      basis: "stated-error",
      reason: "The operator corrected this decision for the lane.",
      ...signedInNow(),
    },
  );
  assert.equal(await noticeShown(listed), false);
  step("steward-reinstated", { problem_id: listed });

  for (const id of [listed, unlisted, draft]) await assertProjectionsRebuild(env.DB, id);
  step("log-rebuilds-every-problem", { problems: 3 });
}

/** ejsx.17: a famous-problem guardrail and the areas follow a problem through
 * fork, merge and publication, and the guardrail text is withheld with the
 * publication that recorded it. */
async function guardrailJourney({
  call,
  enroll,
  env,
  worker,
  origin,
  sponsorCall,
  reviseStatement,
}) {
  const owner = "usr_sponsor_guardrail";
  const otherSponsor = "usr_sponsor_guardrail_other";
  const author = await enroll("guardrail-author", owner);
  const reviewer = await enroll("guardrail-reviewer", otherSponsor);
  const guardrail = {
    canonical_formulation: "FAMOUS_FORMULATION: every nontrivial zero lies on the critical line.",
    variant_distinctions: "FAMOUS_DISTINCTION: this problem is about one finite family only.",
    authoritative_references: ["FAMOUS_REFERENCE: a survey of the critical line, 1998"],
    standing_banner: "FAMOUS_BANNER: the famous problem itself is open.",
  };
  const guardrailText = [
    guardrail.canonical_formulation,
    guardrail.variant_distinctions,
    ...guardrail.authoritative_references,
    guardrail.standing_banner,
  ];
  const kinds = ["formulation", "distinctions", "references", "banner"].map(
    (field) => `guardrail-${field}`,
  );
  const started = Date.now();
  const step = (name, facts = {}) =>
    console.log(
      JSON.stringify({
        stage: "guardrail-inheritance",
        step: name,
        ...facts,
        duration_ms: Date.now() - started,
      }),
    );
  // Fixture time only: the two-per-day creation limit itself stays enforced.
  const nextDay = () =>
    env.DB.prepare("UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?")
      .bind(Date.now() - 86_400_000, owner)
      .run();
  const propose = async (title, extra = {}) => {
    await nextDay();
    return call(
      "/v1/problems",
      {
        title,
        statement: `The stated bound holds for every member of the family named ${title}.`,
        falsifier: "One member of the family that breaks the bound.",
        motivation: "Exercise what a famous problem's variant must keep.",
        areas: ["number-theory"],
        ...extra,
      },
      author,
      201,
    );
  };
  const govern = (id, body, expected = 200, sponsor = owner) =>
    sponsorCall(
      sponsor,
      "POST",
      `/v1/sponsors/problems/${id}/lifecycle`,
      "problem-lifecycle",
      body,
      expected,
    );
  const row = (id) =>
    env.DB.prepare(
      "SELECT status, public_seq, areas, famous_guardrail, writer_cap FROM problems WHERE id = ?",
    )
      .bind(id)
      .first();
  const pages = async (id) => {
    const text = async (path) => {
      const response = await worker.fetch(`${origin}${path}`);
      assert.equal(response.status, 200, path);
      return response.text();
    };
    return {
      face: JSON.parse(await text(`/p/${id}.json`)),
      texts: await Promise.all(
        [`/p/${id}.json`, `/p/${id}.md`, `/p/${id}/full.md`, `/v1/problems/${id}`].map(text),
      ),
      detail: (await call(`/v1/problems/${id}`)).problem,
    };
  };
  const assertShown = async (id) => {
    const { face, texts, detail } = await pages(id);
    const items = face.items.filter((item) => kinds.includes(item.kind));
    assert.deepEqual(
      items.map((item) => item.kind),
      kinds,
    );
    assert.ok(items.every((item) => item.untrusted === true));
    for (const text of texts)
      for (const line of guardrailText) assert.ok(text.includes(line), `${id} shows ${line}`);
    assert.deepEqual(detail.famous_guardrail, guardrail);
    assert.equal(detail.has_famous_guardrail, true);
  };
  const assertWithheld = async (id) => {
    const { face, texts, detail } = await pages(id);
    assert.equal(face.items.filter((item) => kinds.includes(item.kind)).length, 0);
    assert.ok(face.omitted.some((entry) => entry.reason === "guardrail_unavailable"));
    for (const text of texts)
      for (const line of guardrailText) assert.ok(!text.includes(line), `${id} withholds ${line}`);
    assert.equal(detail.famous_guardrail, undefined);
    assert.equal(detail.has_famous_guardrail, true, "the rule still binds");
  };

  // A proposal that names a famous problem gets advice, never a refusal.
  const plain = await propose("A bound near the Riemann hypothesis");
  assert.match(plain.guardrail_suggestion.names, /Riemann hypothesis/);
  assert.match(plain.guardrail_suggestion.fix_hint, /famous_guardrail/);
  const plainId = plain.problem.id;
  const guardedProposal = await propose("Epstein zeta variant of the Riemann hypothesis", {
    areas: ["number-theory", "analysis"],
    famous_guardrail: guardrail,
  });
  assert.equal(guardedProposal.guardrail_suggestion, undefined);
  const guardedId = guardedProposal.problem.id;
  await govern(plainId, { action: "publish" });
  await govern(guardedId, { action: "publish" });
  await assertShown(guardedId);
  step("published-guardrail-shown", { problem_id: guardedId, status: 200, faces: 4 });

  // The fork inherits the guardrail and the areas, and starts with the cap of
  // a new problem.
  await nextDay();
  const forkId = (await govern(guardedId, { action: "fork", title: "A narrower Epstein family" }))
    .forked_problem_id;
  const draft = await row(forkId);
  assert.equal(draft.status, "private-draft");
  assert.deepEqual(JSON.parse(draft.famous_guardrail), guardrail);
  assert.deepEqual(JSON.parse(draft.areas), ["number-theory", "analysis"]);
  assert.equal(draft.writer_cap, 8);
  await govern(forkId, { action: "publish" });
  await assertShown(forkId);
  step("fork-inherits", { problem_id: guardedId, forked_problem_id: forkId, writer_cap: 8 });

  // The published fork reaches result review and still cannot be resolved
  // without a recorded external review.
  await govern(forkId, { action: "set-admission-mode", mode: "open" });
  // A copied statement records no author, so nobody can review it yet
  // (ejsx.74). The Fellow's own statement for the fork can be reviewed.
  await reviseStatement(forkId, owner, author, {
    action: "revise-statement",
    statement: "The stated bound holds for every member of the narrower Epstein family.",
    falsifier: "One member of the narrower family that breaks the bound.",
    motivation: "The narrower family is the first open case.",
  });
  await assertShown(forkId);
  const reviewSession = await call(
    "/v1/sessions",
    { problem_id: forkId, intent: "review" },
    reviewer,
    201,
  );
  await call(
    `/v1/problems/${forkId}/statement-review`,
    {
      session_id: reviewSession.session_id,
      statement_version: 2,
      verdict: "statement-clear",
      basis: "The family, the bound and the falsifier are explicit.",
    },
    reviewer,
    200,
  );
  const authorSession = await call(
    "/v1/sessions",
    { problem_id: forkId, intent: "prove" },
    author,
    201,
  );
  const claimDraft = await call(
    `/v1/sessions/${authorSession.session_id}/workshop`,
    { type: "claim-draft", title: "Bound", body_md: "The bound for the family.", relates_to: [] },
    author,
    201,
  );
  const claim = await call(
    `/v1/sessions/${authorSession.session_id}/promote`,
    {
      workshop_id: claimDraft.workshop_id,
      kind: "conjecture",
      statement: "The bound holds for every member of the narrower Epstein family.",
      falsifier: "One member of the narrower family that breaks the bound.",
    },
    author,
    201,
  );
  const disclosurePath = `/v1/sponsors/disclosures/${forkId}/${claim.claim_id}/1`;
  const disclosure = await sponsorCall(owner, "GET", disclosurePath, "sponsor.disclosure.read");
  for (const scope of disclosure.scopes) {
    await sponsorCall(owner, "POST", disclosurePath, "sponsor.disclosure.write", {
      scope_id: scope.scope_id,
      expected_lineage_digest: disclosure.lineage_digest,
      expected_revision: scope.revision,
      decision: "no-undisclosed",
      disclosures: [],
    });
  }
  await govern(forkId, {
    action: "enter-result-review",
    result_claim: { claim_id: claim.claim_id, version: 1 },
  });
  const beforeResolution = await row(forkId);
  assert.equal(beforeResolution.status, "under-result-review");
  for (const proof of [undefined, "Two outside experts checked it."]) {
    const refused = await govern(
      forkId,
      {
        action: "resolve",
        direction: "affirmed",
        closing_synthesis: {
          summary: "The bound holds for the narrower family.",
          no_claim_boundary: {
            verified: ["the narrower family"],
            mechanisms: ["direct bound"],
            independence_tiers: ["T2"],
            remaining_external_validation: ["the famous problem"],
          },
        },
        ...(proof === undefined ? {} : { external_expert_review_proof: proof }),
      },
      422,
    );
    assert.equal(refused.code, "PREMATURE_RESOLUTION");
    assert.match(refused.detail, /Famous-problem resolution requires recorded external expert/);
  }
  assert.deepEqual(await row(forkId), beforeResolution);
  step("fork-resolution-refused", {
    problem_id: forkId,
    status: 422,
    code: "PREMATURE_RESOLUTION",
    refusals: 2,
  });

  // A draft without an area is not published. Following the refusal's own
  // example works. Forks made before this rule had an empty list, so the row
  // is set to one here.
  const bareId = (await propose("Family without a subject")).problem.id;
  await env.DB.prepare("UPDATE problems SET areas = '[]' WHERE id = ?").bind(bareId).run();
  const noArea = await govern(bareId, { action: "publish" }, 422);
  assert.equal(noArea.code, "STATEMENT_INCOMPLETE");
  assert.match(noArea.fix_hint, /set-areas/);
  assert.equal((await row(bareId)).status, "private-draft");
  const { headers: _headers, ...setAreas } = noArea.example;
  await govern(bareId, setAreas, 403, otherSponsor);
  const events = "SELECT COUNT(*) AS n FROM events WHERE problem_id = ?";
  const receipt = await govern(bareId, setAreas);
  assert.deepEqual(receipt.problem.areas, setAreas.areas);
  assert.equal((await env.DB.prepare(events).bind(bareId).first()).n, 0);
  await govern(bareId, { action: "publish" });
  assert.deepEqual((await call(`/v1/problems/${bareId}`)).problem.areas, setAreas.areas);
  assert.equal((await govern(bareId, setAreas, 409)).code, "OBJECT_VERSION_CONFLICT");
  step("area-required", { problem_id: bareId, refused: 422, code: noArea.code, published: 200 });

  // Merging must not drop the guardrail. The other direction keeps it.
  const beforeMerge = await row(guardedId);
  const dropped = await govern(guardedId, { action: "merge", canonical_problem_id: plainId }, 422);
  assert.equal(dropped.code, "STATEMENT_INCOMPLETE");
  assert.deepEqual(await row(guardedId), beforeMerge);
  await govern(plainId, { action: "merge", canonical_problem_id: guardedId });
  assert.equal((await row(plainId)).status, "retired");
  step("merge-keeps-guardrail", { problem_id: guardedId, refused: 422, merged_from: plainId });

  // After a statement revision, the publish event can be hidden while the
  // current statement stays public. The guardrail text goes with the event.
  await reviseStatement(guardedId, owner, author, {
    action: "revise-statement",
    statement: "The stated bound holds for every member of the family up to height 100.",
    falsifier: "One member of the family, below height 100, that breaks the bound.",
    motivation: "A bounded version of the same question.",
  });
  await assertShown(guardedId);
  const setVisibility = (visibility, version) =>
    env.DB.prepare(`INSERT INTO content_controls
      (control_id, problem_id, target_kind, target_ref, visibility, source,
       reason_category, actor, reason, version, created_at)
      VALUES (?, ?, 'event', '#1', ?, 'operator', 'privacy', 'guardrail-fixture',
        'Exercise the visibility of the first publication.', ?, ?)`)
      .bind(`CC-guardrail-${version}`, guardedId, visibility, version, new Date().toISOString())
      .run();
  await setVisibility("hidden", 1);
  await assertWithheld(guardedId);
  await nextDay();
  const beforeFork = await row(guardedId);
  const withheldFork = await govern(
    guardedId,
    { action: "fork", title: "A fork of withheld text" },
    409,
  );
  assert.equal(withheldFork.code, "OBJECT_VERSION_CONFLICT");
  assert.ok(!JSON.stringify(withheldFork).includes("FAMOUS_"));
  assert.deepEqual(await row(guardedId), beforeFork);
  await setVisibility("visible", 2);
  await assertShown(guardedId);
  const restoredFork = await govern(guardedId, {
    action: "fork",
    title: "A fork after the text returned",
  });
  assert.deepEqual(
    JSON.parse((await row(restoredFork.forked_problem_id)).famous_guardrail),
    guardrail,
  );
  step("withheld-publication", {
    problem_id: guardedId,
    refused: 409,
    code: withheldFork.code,
    forked_problem_id: restoredFork.forked_problem_id,
  });

  for (const id of [plainId, guardedId, forkId, bareId]) await assertProjectionsRebuild(env.DB, id);
  step("log-rebuilds-every-problem", { problems: 4 });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runLocalWorkerJourney(problemGovernanceJourney)
    .then((receipt) => {
      console.log(
        JSON.stringify({
          kind: "problem-governance-real-bindings-complete",
          status: "pass",
          receipt,
        }),
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error(
        JSON.stringify({
          kind: "problem-governance-real-bindings-complete",
          status: "fail",
          repeat: "node apps/wire/test/integration/problem-governance-real-bindings.mjs",
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        }),
      );
      process.exit(1);
    });
}
