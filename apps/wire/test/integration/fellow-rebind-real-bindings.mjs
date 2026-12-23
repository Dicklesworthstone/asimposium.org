import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { parseStoaRebindUrl } from "@asimposium/contracts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

// dwml on real local Workerd/D1: after an accepted transfer the receiving
// sponsor rebinds the Fellow over HTTP. It mints a rebind URL (fragment
// secret), the Fellow's agent claims it with its exact identity and polls,
// the sponsor sees the claim and approves it, and the next poll issues one
// fresh credential bound to the transferred grant (0087/0088). Nothing else
// reaches the Fellow: not a direct credential insert without an approved
// rebind, not the former sponsor, not a mismatched declaration, not a
// pre-transfer credential.
//
// ejsx.83: a sponsor also gives its own Fellow a new token when that Fellow has no
// live one: lost and revoked, at its end, or approved and never collected (0192).
await runLocalWorkerJourney(async (lane) => {
  const { call, enroll, fixtures, sponsorCall, env, worker, origin } = lane;
  const A = "usr_rebind_alpha";
  const B = "usr_rebind_beta";
  const moved = await enroll("rebind-moved", A);
  await enroll("rebind-beta-own", B);
  const hello = await call("/v1/hello", undefined, moved);
  const movedId = hello.fellow.fellow_id;
  const identity = await env.DB.prepare(
    "SELECT name, model, harness FROM enrollment_fellows WHERE fellow_id = ?",
  )
    .bind(movedId)
    .first();
  const now = () => Math.floor(Date.now() / 1000);

  const transferTo = async (from, to) => {
    const offer = await sponsorCall(
      from,
      "POST",
      "/v1/sponsors/transfers",
      "sponsor.transfer.initiate",
      {
        fellow_id: movedId,
        target_sponsor_id: to,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: now(),
        directive_attestation: "no_directives",
      },
      201,
    );
    await sponsorCall(
      to,
      "POST",
      `/v1/sponsors/transfers/${offer.transfer_id}/accept`,
      "sponsor.transfer.accept",
      {
        transfer_id: offer.transfer_id,
        confirm: "accept-fellow-transfer",
        step_up_authenticated_at: now(),
      },
      200,
    );
  };
  const resume = (sponsor) =>
    sponsorCall(sponsor, "POST", "/v1/fellows/lifecycle", "fellow.lifecycle.change", {
      fellow_id: movedId,
      status: "active",
      confirm: "change-fellow-lifecycle",
      step_up_authenticated_at: now(),
    });
  const mintRebind = (sponsor, expected = 201) =>
    sponsorCall(
      sponsor,
      "POST",
      "/v1/sponsors/rebinds",
      "sponsor.rebind.create",
      {
        fellow_id: movedId,
        confirm: "rebind-transferred-fellow",
        step_up_authenticated_at: now(),
      },
      expected,
    );
  const decide = (sponsor, rebindId, decision, expected = 200) =>
    sponsorCall(
      sponsor,
      "POST",
      `/v1/sponsors/rebinds/${rebindId}/decision`,
      "sponsor.rebind.decide",
      {
        rebind_id: rebindId,
        decision,
        confirm: "decide-fellow-rebind",
        step_up_authenticated_at: now(),
      },
      expected,
    );
  const listed = async (sponsor, rebindId) =>
    (await sponsorCall(sponsor, "GET", "/v1/sponsors/rebinds", "sponsor.rebind.list")).rebinds.find(
      (rebind) => rebind.rebind_id === rebindId,
    );
  const claim = (rebind, declared, expected = 202, key) =>
    call(
      "/v1/fellows/rebind",
      {
        rebind_id: rebind.rebind_id,
        secret: rebind.secret,
        name: declared.name,
        model: declared.model,
        harness: declared.harness,
      },
      undefined,
      expected,
      key,
    );
  const poll = (flowHandle, key, expected = 200) =>
    call("/v1/fellows/rebind/flow", { flow_handle: flowHandle }, undefined, expected, key);

  // A -> B: every pre-transfer credential is dead, the Fellow is paused.
  await transferTo(A, B);
  await call("/v1/hello", undefined, moved, 401);

  // No credential reaches the moved grant without an approved rebind, not
  // even one inserted directly in D1 as the issuance statement would.
  const grant = await env.DB.prepare(
    "SELECT granted_scopes_json, granted_resources_json FROM enrollment_grants WHERE fellow_id = ?",
  )
    .bind(movedId)
    .first();
  await assert.rejects(
    env.DB.prepare(
      `INSERT INTO fellow_tokens (
         credential_id, proposal_id, fellow_id, sponsor_id, token_hash,
         granted_scopes_json, granted_resources_json, issued_at, expires_at,
         revoked_at, last_used_at, credential_profile, credential_origin
       ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'bearer', 'harness-migration')`,
    )
      .bind(
        "cred-lane-unapproved",
        movedId,
        B,
        createHash("sha256").update(randomBytes(32)).digest("hex"),
        grant.granted_scopes_json,
        grant.granted_resources_json,
        Date.now(),
        Date.now() + 3_600_000,
      )
      .run(),
    /credential durable authority/,
    "a credential without an approved rebind is refused",
  );

  // Only the receiving sponsor can rebind.
  assert.equal((await mintRebind(A, 409)).code, "REBIND_FELLOW_NOT_ELIGIBLE");

  // A claim declaring a different Fellow cannot be approved; the sponsor denies it.
  const first = await mintRebind(B);
  const parsedUrl = parseStoaRebindUrl(first.rebind_url);
  assert.equal(parsedUrl?.rebindId, first.rebind_id, "the URL names this rebind");
  assert.equal(parsedUrl?.secret, first.secret, "the secret lives only in the fragment");
  const capsule = await worker.fetch(`${origin}/rebind/${first.rebind_id}`, {
    headers: { accept: "application/json" },
  });
  assert.equal(capsule.status, 200);
  const capsuleBody = await capsule.json();
  assert.equal(capsuleBody.fellow_name, identity.name);
  assert.equal(
    JSON.stringify(capsuleBody).includes(first.secret),
    false,
    "no secret in the capsule",
  );
  const markdown = await (
    await worker.fetch(`${origin}/rebind/${first.rebind_id}`, {
      headers: { accept: "text/markdown" },
    })
  ).text();
  assert.match(markdown, /# ASImposium Fellow rebind/);
  assert.ok(
    markdown.includes(`${origin}/v1/fellows/rebind`),
    "the claim command names this origin",
  );
  assert.equal(markdown.includes(first.secret), false, "no secret in the Markdown face");
  assert.equal(
    (await claim({ ...first, secret: `v1.${"A".repeat(43)}` }, identity, 400)).code,
    "REBIND_CLAIM_INVALID",
    "a wrong secret is the opaque refusal",
  );
  const imposter = await claim(first, { ...identity, model: "someone-else/model-9" });
  assert.equal((await listed(B, first.rebind_id)).claim.matches_fellow, false);
  assert.equal(
    (await decide(B, first.rebind_id, "approve", 422)).code,
    "REBIND_DECLARATION_MISMATCH",
  );
  assert.equal((await decide(A, first.rebind_id, "deny", 404)).code, "REBIND_NOT_FOUND");
  await decide(B, first.rebind_id, "deny");
  assert.equal((await poll(imposter.flow_handle)).status, "access_denied");
  assert.equal(
    (await claim(first, identity, 400)).code,
    "REBIND_CLAIM_INVALID",
    "a claimed rebind cannot be claimed again",
  );

  // hmda: an approved rebind not yet redeemed dies with a later transfer.
  // glpz: B passes the still paused Fellow on (its status evidence is kept).
  const stale = await mintRebind(B);
  const staleClaim = await claim(stale, identity);
  await decide(B, stale.rebind_id, "approve");
  await transferTo(B, A);
  await transferTo(A, B);
  assert.equal(
    (await poll(staleClaim.flow_handle)).status,
    "expired_token",
    "a rebind approved before a later transfer issues nothing",
  );
  assert.equal((await listed(B, stale.rebind_id)).status, "superseded");

  // The Fellow's own claim, approved: one credential, replayable by its key.
  const second = await mintRebind(B);
  const claimed = await claim(second, identity, 202, "rebind-claim-key");
  assert.deepEqual(
    await claim(second, identity, 202, "rebind-claim-key"),
    claimed,
    "a same-key claim retry replays its flow handle",
  );
  assert.equal((await poll(claimed.flow_handle)).status, "authorization_pending");
  const summary = await listed(B, second.rebind_id);
  assert.equal(summary.status, "awaiting-approval");
  assert.equal(summary.claim.matches_fellow, true);
  assert.equal((await decide(A, second.rebind_id, "approve", 404)).code, "REBIND_NOT_FOUND");
  await decide(B, second.rebind_id, "approve");
  const issued = await poll(claimed.flow_handle, "rebind-poll-key");
  assert.equal(issued.status, "approved");
  assert.deepEqual(
    await poll(claimed.flow_handle, "rebind-poll-key"),
    issued,
    "the same poll key replays the one token",
  );
  assert.equal((await poll(claimed.flow_handle, undefined, 400)).code, "FLOW_INVALID");
  assert.equal((await listed(B, second.rebind_id)).status, "redeemed");

  // The new bearer works once the receiving sponsor resumes the Fellow.
  await call("/v1/hello", undefined, issued.token, 401);
  await resume(B);
  assert.equal((await call("/v1/hello", undefined, issued.token)).fellow.fellow_id, movedId);
  await call("/v1/hello", undefined, moved, 401);

  // B -> A: B's credential dies; A rebinds the same way and its token works.
  await transferTo(B, A);
  await call("/v1/hello", undefined, issued.token, 401);
  // x223: back under A, the original enrollment's sponsor matches again, yet
  // a credential still needs a redeemed rebind of the transfer that moved it.
  await assert.rejects(
    env.DB.prepare(
      `INSERT INTO fellow_tokens (
         credential_id, proposal_id, fellow_id, sponsor_id, token_hash,
         granted_scopes_json, granted_resources_json, issued_at, expires_at,
         revoked_at, last_used_at, credential_profile, credential_origin
       ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'bearer', 'harness-migration')`,
    )
      .bind(
        "cred-lane-returned-unapproved",
        movedId,
        A,
        createHash("sha256").update(randomBytes(32)).digest("hex"),
        grant.granted_scopes_json,
        grant.granted_resources_json,
        Date.now(),
        Date.now() + 3_600_000,
      )
      .run(),
    /credential durable authority/,
    "back with its first sponsor, a credential still needs an approved rebind",
  );
  const back = await mintRebind(A);
  const backClaim = await claim(back, identity);
  await decide(A, back.rebind_id, "approve");
  const backToken = (await poll(backClaim.flow_handle)).token;
  await resume(A);
  assert.equal((await call("/v1/hello", undefined, backToken)).fellow.fellow_id, movedId);
  await call("/v1/hello", undefined, moved, 401);

  // xya1: an archived Fellow (revoked, then archived) cannot be rebound. A
  // rebind approved before that polls expired_token, never a fake outage.
  const doomedToken = await enroll("rebind-doomed", A);
  const doomedId = (await call("/v1/hello", undefined, doomedToken)).fellow.fellow_id;
  const doomedIdentity = await env.DB.prepare(
    "SELECT name, model, harness FROM enrollment_fellows WHERE fellow_id = ?",
  )
    .bind(doomedId)
    .first();
  const doomedOffer = await sponsorCall(
    A,
    "POST",
    "/v1/sponsors/transfers",
    "sponsor.transfer.initiate",
    {
      fellow_id: doomedId,
      target_sponsor_id: B,
      confirm: "initiate-fellow-transfer",
      step_up_authenticated_at: now(),
      directive_attestation: "no_directives",
    },
    201,
  );
  await sponsorCall(
    B,
    "POST",
    `/v1/sponsors/transfers/${doomedOffer.transfer_id}/accept`,
    "sponsor.transfer.accept",
    {
      transfer_id: doomedOffer.transfer_id,
      confirm: "accept-fellow-transfer",
      step_up_authenticated_at: now(),
    },
    200,
  );
  const doomedRebind = await sponsorCall(
    B,
    "POST",
    "/v1/sponsors/rebinds",
    "sponsor.rebind.create",
    { fellow_id: doomedId, confirm: "rebind-transferred-fellow", step_up_authenticated_at: now() },
    201,
  );
  const doomedClaim = await claim(doomedRebind, doomedIdentity);
  await decide(B, doomedRebind.rebind_id, "approve");
  for (const status of ["revoked", "archived"]) {
    await sponsorCall(B, "POST", "/v1/fellows/lifecycle", "fellow.lifecycle.change", {
      fellow_id: doomedId,
      status,
      confirm: "change-fellow-lifecycle",
      step_up_authenticated_at: now(),
    });
  }
  assert.equal((await listed(B, doomedRebind.rebind_id)).status, "expired");
  assert.equal((await poll(doomedClaim.flow_handle)).status, "expired_token");
  assert.equal(
    (
      await sponsorCall(
        B,
        "POST",
        "/v1/sponsors/rebinds",
        "sponsor.rebind.create",
        {
          fellow_id: doomedId,
          confirm: "rebind-transferred-fellow",
          step_up_authenticated_at: now(),
        },
        409,
      )
    ).code,
    "REBIND_FELLOW_NOT_ELIGIBLE",
  );

  // xya1: a rebind still waiting on its claim or on approval dies when the
  // Fellow is marked compromised: the claim is the opaque refusal, the capsule
  // no longer renders, and a claimed flow polls expired_token, not pending.
  const receive = async (name) => {
    const token = await enroll(name, A);
    const id = (await call("/v1/hello", undefined, token)).fellow.fellow_id;
    const declared = await env.DB.prepare(
      "SELECT name, model, harness FROM enrollment_fellows WHERE fellow_id = ?",
    )
      .bind(id)
      .first();
    const offer = await sponsorCall(
      A,
      "POST",
      "/v1/sponsors/transfers",
      "sponsor.transfer.initiate",
      {
        fellow_id: id,
        target_sponsor_id: B,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: now(),
        directive_attestation: "no_directives",
      },
      201,
    );
    await sponsorCall(
      B,
      "POST",
      `/v1/sponsors/transfers/${offer.transfer_id}/accept`,
      "sponsor.transfer.accept",
      {
        transfer_id: offer.transfer_id,
        confirm: "accept-fellow-transfer",
        step_up_authenticated_at: now(),
      },
      200,
    );
    const rebind = await sponsorCall(
      B,
      "POST",
      "/v1/sponsors/rebinds",
      "sponsor.rebind.create",
      { fellow_id: id, confirm: "rebind-transferred-fellow", step_up_authenticated_at: now() },
      201,
    );
    return { id, declared, rebind };
  };
  const compromise = (id) =>
    sponsorCall(B, "POST", "/v1/fellows/lifecycle", "fellow.lifecycle.change", {
      fellow_id: id,
      status: "compromised",
      confirm: "change-fellow-lifecycle",
      step_up_authenticated_at: now(),
    });
  const unclaimed = await receive("rebind-compromised-unclaimed");
  const pendingFellow = await receive("rebind-compromised-claimed");
  const claimedFlow = await claim(pendingFellow.rebind, pendingFellow.declared);
  assert.equal((await poll(claimedFlow.flow_handle)).status, "authorization_pending");
  await compromise(unclaimed.id);
  await compromise(pendingFellow.id);
  assert.equal(
    (await worker.fetch(`${origin}/rebind/${unclaimed.rebind.rebind_id}`)).status === 200,
    false,
    "the capsule of a compromised Fellow's rebind does not render",
  );
  assert.equal(
    (await claim(unclaimed.rebind, unclaimed.declared, 400)).code,
    "REBIND_CLAIM_INVALID",
    "a compromised Fellow's rebind cannot be claimed",
  );
  assert.equal(
    (await poll(claimedFlow.flow_handle)).status,
    "expired_token",
    "a claimed rebind of a compromised Fellow is over, not pending",
  );
  assert.equal((await listed(B, pendingFellow.rebind.rebind_id)).status, "expired");
  assert.equal(
    (await decide(B, pendingFellow.rebind.rebind_id, "approve", 409)).code,
    "REBIND_NOT_DECIDABLE",
  );
  assert.equal(
    (
      await sponsorCall(
        B,
        "POST",
        "/v1/sponsors/rebinds",
        "sponsor.rebind.create",
        {
          fellow_id: unclaimed.id,
          confirm: "rebind-transferred-fellow",
          step_up_authenticated_at: now(),
        },
        409,
      )
    ).code,
    "REBIND_FELLOW_NOT_ELIGIBLE",
    "a compromised Fellow cannot be minted a new rebind",
  );

  // 6prt: the receiving sponsor's panic after the transfer ends rebinding on
  // that grant: an approved rebind expires and a new one is refused, never 503.
  const ownOf = async (sponsor, id) =>
    (await sponsorCall(sponsor, "GET", "/v1/fellows", "fellows.list")).fellows.find(
      (fellow) => fellow.fellow_id === id,
    );
  // A received Fellow has one live token as well, never two: the next rebind waits.
  assert.equal((await mintRebind(A, 409)).code, "REBIND_FELLOW_NOT_ELIGIBLE");
  const held = await ownOf(A, movedId);
  assert.equal(held.rebind_basis, undefined);
  assert.equal(held.credentials.length, 1);
  await sponsorCall(A, "POST", "/v1/fellows/credentials/revoke", "fellow.credential.revoke", {
    fellow_id: movedId,
    credential_id: held.credentials[0].credential_id,
    confirm: "revoke-credential",
    step_up_authenticated_at: now(),
  });
  assert.equal((await ownOf(A, movedId)).rebind_basis, "received-by-transfer");
  const late = await mintRebind(A);
  const lateClaim = await claim(late, identity);

  // A Fellow that cannot work again moves nowhere: marked compromised, or approved before
  // the panic that comes now. An offer from before does not help either.
  const offerOf = (fellowId, from, to, expected) =>
    sponsorCall(
      from,
      "POST",
      "/v1/sponsors/transfers",
      "sponsor.transfer.initiate",
      {
        fellow_id: fellowId,
        target_sponsor_id: to,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: now(),
        directive_attestation: "no_directives",
      },
      expected,
    );
  assert.equal((await offerOf(unclaimed.id, B, A, 404)).code, "TRANSFER_FELLOW_NOT_OWNED");
  assert.equal((await ownOf(B, unclaimed.id)).status, "compromised");
  const beforePanic = await offerOf(movedId, A, B, 201);
  await sponsorCall(A, "POST", "/v1/sponsors/panic", "sponsor.panic", {
    confirm: "revoke-all-fellow-credentials",
    step_up_authenticated_at: now(),
  });
  assert.equal(
    (await decide(A, late.rebind_id, "approve", 409)).code,
    "REBIND_NOT_DECIDABLE",
    "an approval that can issue no token is refused",
  );
  assert.equal((await poll(lateClaim.flow_handle)).status, "expired_token");
  assert.equal((await mintRebind(A, 409)).code, "REBIND_FELLOW_NOT_ELIGIBLE");
  assert.equal(
    (
      await sponsorCall(
        B,
        "POST",
        `/v1/sponsors/transfers/${beforePanic.transfer_id}/accept`,
        "sponsor.transfer.accept",
        {
          transfer_id: beforePanic.transfer_id,
          confirm: "accept-fellow-transfer",
          step_up_authenticated_at: now(),
        },
        404,
      )
    ).code,
    "TRANSFER_FELLOW_NOT_OWNED",
  );
  assert.equal(await ownOf(B, movedId), undefined);

  // ejsx.83: the sponsor of a Fellow that no transfer moved.
  const C = "usr_rebind_gamma";
  const ask = (fellowId, expected = 201, sponsor = C, confirm = "rebind-fellow-without-token") =>
    sponsorCall(
      sponsor,
      "POST",
      "/v1/sponsors/rebinds",
      "sponsor.rebind.create",
      { fellow_id: fellowId, confirm, step_up_authenticated_at: now() },
      expected,
    );
  const refusedFor = async (...request) => {
    const [fellowId, sponsor, confirm] = request;
    assert.equal((await ask(fellowId, 409, sponsor, confirm)).code, "REBIND_FELLOW_NOT_ELIGIBLE");
  };
  const inventory = async (fellowId) =>
    (await sponsorCall(C, "GET", "/v1/fellows", "fellows.list")).fellows.find(
      (fellow) => fellow.fellow_id === fellowId,
    );
  const declaredBy = (fellowId) =>
    env.DB.prepare("SELECT name, model, harness FROM enrollment_fellows WHERE fellow_id = ?")
      .bind(fellowId)
      .first();
  const answersAs = async (token) => (await call("/v1/hello", undefined, token)).fellow.fellow_id;
  /** The whole way over HTTP, from the sponsor's request to the agent's token. */
  const replaced = async (fellowId) => {
    assert.equal((await inventory(fellowId)).rebind_basis, "no-live-token");
    const rebind = await ask(fellowId);
    const { flow_handle } = await claim(rebind, await declaredBy(fellowId));
    assert.equal((await poll(flow_handle)).status, "authorization_pending");
    await decide(C, rebind.rebind_id, "approve");
    const { token } = await poll(flow_handle);
    assert.equal(await answersAs(token), fellowId, "the same Fellow, working at once");
    const after = await inventory(fellowId);
    assert.equal(after.rebind_basis, undefined);
    assert.equal(after.credentials.length, 1, "one live token, never two");
    await refusedFor(fellowId);
    return token;
  };
  /** Approved by its sponsor; the agent holds the flow handle and has no token yet. */
  const uncollected = async (name) => {
    const minted = await fixtures.mint(C, ["review"]);
    const { flow_handle } = await call(
      "/v1/fellows",
      {
        enrollment_id: minted.enrollmentId,
        secret: minted.secret,
        name,
        model: "synthetic-problem-model",
        harness: "local-problem-lifecycle-proof",
      },
      undefined,
      202,
    );
    await fixtures.approve(C, minted.enrollmentId);
    const { fellow_id } = await env.DB.prepare(
      "SELECT fellow_id FROM enrollment_fellows WHERE name = ?",
    )
      .bind(name)
      .first();
    return { fellowId: fellow_id, flowHandle: flow_handle };
  };

  // The agent lost its token. While that token is live, nobody gets another one.
  const lost = await enroll("rebind-lost", C);
  const lostId = await answersAs(lost);
  assert.equal((await inventory(lostId)).rebind_basis, undefined);
  await refusedFor(lostId);
  await sponsorCall(C, "POST", "/v1/fellows/credentials/revoke", "fellow.credential.revoke", {
    fellow_id: lostId,
    credential_id: (await inventory(lostId)).credentials[0].credential_id,
    confirm: "revoke-credential",
    step_up_authenticated_at: now(),
  });
  await call("/v1/hello", undefined, lost, 401);
  await refusedFor(lostId, B);
  await refusedFor(lostId, C, "rebind-transferred-fellow");
  await refusedFor(lostId, C, "rebind-reinstated-fellow");
  await replaced(lostId);
  await call("/v1/hello", undefined, lost, 401);

  // The token reached its end. Only its lifetime is shorter here than in production.
  const ending = await uncollected("rebind-ended");
  const endingToken = `asimp_ag_${randomBytes(32).toString("base64url")}`;
  const endingHash = createHash("sha256").update(endingToken).digest("hex");
  const issuedAt = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE enrollment_proposals SET token_hash = ?, token_issued_at = ? WHERE fellow_id = ?",
    ).bind(endingHash, issuedAt, ending.fellowId),
    env.DB.prepare(
      `INSERT INTO fellow_tokens (credential_id, proposal_id, fellow_id, sponsor_id, token_hash,
         granted_scopes_json, granted_resources_json, issued_at, expires_at, credential_profile)
       SELECT 'cred-' || proposal_id, proposal_id, fellow_id, sponsor_id, ?, granted_scopes_json,
              granted_resources_json, ?, ?, 'bearer'
         FROM enrollment_grants WHERE fellow_id = ?`,
    ).bind(endingHash, issuedAt, issuedAt + 4_000, ending.fellowId),
  ]);
  assert.equal((await inventory(ending.fellowId)).credentials.length, 1);
  await refusedFor(ending.fellowId);
  await new Promise((resolve) => setTimeout(resolve, issuedAt + 4_050 - Date.now()));
  await call("/v1/hello", undefined, endingToken, 401);
  await replaced(ending.fellowId);

  // Never collected: one of the two ways ends in a token, and the other one stops.
  const waiting = await uncollected("rebind-uncollected");
  await replaced(waiting.fellowId);
  assert.equal(
    (await call("/v1/fellows/flow", { flow_handle: waiting.flowHandle }, undefined, 400)).code,
    "FLOW_INVALID",
  );
  assert.equal((await inventory(waiting.fellowId)).credentials.length, 1);

  // The sponsor revokes the Fellow after the poll has read that a token is due, and before the
  // write that issues it. The write asks again, so no token comes into being.
  const raced = await uncollected("rebind-raced");
  const racedRebind = await ask(raced.fellowId);
  const { flow_handle: racedFlow } = await claim(racedRebind, await declaredBy(raced.fellowId));
  await decide(C, racedRebind.rebind_id, "approve");
  await fixtures.armFellowRevocationAfterNextRead(
    C,
    raced.fellowId,
    "FROM fellow_rebinds WHERE flow_handle_hash",
  );
  assert.equal((await poll(racedFlow, undefined, 400)).code, "FLOW_INVALID");
  assert.equal(await fixtures.raceStillArmed(), false, "the revocation came in between");
  assert.equal(
    (
      await env.DB.prepare("SELECT status FROM enrollment_fellows WHERE fellow_id = ?")
        .bind(raced.fellowId)
        .first()
    ).status,
    "revoked",
  );
  assert.equal((await poll(racedFlow)).status, "expired_token");
  assert.deepEqual((await inventory(raced.fellowId)).credentials, []);

  // A revoked Fellow stays out, and so does everyone approved before a panic.
  const ended = await uncollected("rebind-revoked");
  await sponsorCall(C, "POST", "/v1/fellows/lifecycle", "fellow.lifecycle.change", {
    fellow_id: ended.fellowId,
    status: "revoked",
    confirm: "change-fellow-lifecycle",
    step_up_authenticated_at: now(),
  });
  await refusedFor(ended.fellowId);
  await sponsorCall(C, "POST", "/v1/sponsors/panic", "sponsor.panic", {
    confirm: "revoke-all-fellow-credentials",
    step_up_authenticated_at: now(),
  });
  for (const id of [lostId, ending.fellowId, waiting.fellowId]) {
    assert.equal((await inventory(id)).rebind_basis, undefined);
    await refusedFor(id);
  }

  console.log(
    JSON.stringify({
      kind: "fellow-rebind-real-bindings",
      status: "pass",
      boundary: "local Workerd/D1; signed sponsor envelopes; no staging, no browser",
    }),
  );
  return { status: "pass" };
});
