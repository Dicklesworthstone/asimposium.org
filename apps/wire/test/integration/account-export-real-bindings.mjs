import assert from "node:assert/strict";
import { encodeSponsorFellowCursor, SponsorFellowListResponseSchema } from "@asimposium/contracts";
import {
  SPONSOR_DATA_EXPORT_MAX_RESPONSE_BYTES,
  SPONSOR_DATA_EXPORT_SECTIONS,
  SponsorDataExportResponseSchema,
} from "@asimposium/contracts/account-export";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

// Genuine Workerd, D1 and private R2. Enrollment approval and the screening
// verdict use the shared fixtures; export, workshop, transfer and auth are the
// mounted production paths. No live Google OAuth or browser proof is claimed.
assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");
await runLocalWorkerJourney(async ({ call, enroll, fixtures, sponsorCall, env }) => {
  const owner = "usr_export_author";
  const receiver = "usr_export_receiver";
  const firstDirective =
    "PRIVATE_FIRST_DIRECTIVE_CANARY: preserve the original boundary assumptions.";
  await sponsorCall(owner, "POST", "/v1/sponsors/bootstrap", "sponsor.bootstrap", {}, 201);
  const invitation = await sponsorCall(
    owner,
    "POST",
    "/v1/enrollments",
    "enrollment.mint",
    {
      requested_scopes: ["promote", "review", "propose-problems"],
      first_directive: firstDirective,
      event_budget: 1000,
    },
    201,
  );
  const identity = {
    name: "export-author",
    model: "synthetic-export-model",
    harness: "local-account-export",
  };
  const claimed = await call(
    "/v1/fellows",
    {
      enrollment_id: invitation.enrollment_id,
      secret: invitation.secret,
      ...identity,
    },
    undefined,
    202,
  );
  await fixtures.approve(owner, invitation.enrollment_id);
  const token = (await call("/v1/fellows/flow", { flow_handle: claimed.flow_handle })).token;
  const reviewer = await enroll("export-reviewer", receiver);
  const fellow = (await call("/v1/hello", undefined, token)).fellow.fellow_id;
  const created = await call(
    "/v1/problems",
    {
      title: "Exported finite path work",
      statement: "Every finite simple path with n edges has n plus one vertices.",
      falsifier: "A finite simple path whose vertex count is not one greater than its edge count.",
      motivation: "Preserve exact finite combinatorial work when its sponsor moves or leaves.",
      areas: ["combinatorics"],
    },
    token,
    201,
  );
  const problem = created.problem.id;
  await sponsorCall(
    owner,
    "POST",
    `/v1/sponsors/problems/${problem}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
  );
  const rs = await call("/v1/sessions", { problem_id: problem, intent: "review" }, reviewer, 201);
  await call(
    `/v1/problems/${problem}/statement-review`,
    {
      session_id: rs.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The finite path, integer edge count, and exact boundary vertex count are explicit.",
    },
    reviewer,
  );
  const session = await call(
    "/v1/sessions",
    { problem_id: problem, intent: "explore" },
    token,
    201,
  );
  const fullBody =
    "PRIVATE_EXPORT_WORK_CANARY: record the deliberately chosen finite boundary cases. ".repeat(60);
  const draft = await call(
    `/v1/sessions/${session.session_id}/workshop`,
    {
      type: "scratch",
      title: "Private finite boundary cases",
      body_md: fullBody,
    },
    token,
    201,
  );
  const original = await env.DB.prepare(
    "SELECT cas_hash FROM workshop_objects WHERE workshop_id = ?",
  )
    .bind(draft.workshop_id)
    .first();
  assert.match(original.cas_hash, /^sha256:[a-f0-9]{64}$/);
  const directive = "PRIVATE_EXPORT_DIRECTIVE_CANARY: check the empty path separately.";
  await sponsorCall(
    owner,
    "POST",
    "/v1/sponsors/directives",
    "issue-directive",
    {
      fellow_id: fellow,
      problem_id: problem,
      verb: "focus",
      text: directive,
    },
    201,
  );

  const path = "/v1/sponsors/account/export-page";
  const read = async (sponsor, cursor, expected = 200) => {
    const value = await sponsorCall(
      sponsor,
      "POST",
      path,
      "sponsor.account.export-page",
      cursor ? { cursor } : {},
      expected,
    );
    return expected === 200 ? SponsorDataExportResponseSchema.parse(value) : value;
  };
  const collect = async (sponsor) => {
    const pages = [];
    let cursor;
    do {
      const page = await read(sponsor, cursor);
      assert.equal(page.sponsor_id, sponsor);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= SPONSOR_DATA_EXPORT_MAX_RESPONSE_BYTES);
      if (pages.length) assert.deepEqual(page.snapshot, pages[0].snapshot);
      pages.push(page);
      cursor = page.next_cursor;
      assert.ok(pages.length < 100, "export terminates");
    } while (cursor);
    assert.deepEqual(
      [...new Set(pages.map((page) => page.section))],
      [...SPONSOR_DATA_EXPORT_SECTIONS],
    );
    return pages;
  };

  await call(path, {}, token, 403);
  await call(path, {}, undefined, 403);
  await sponsorCall(owner, "POST", path, "workshop.read", {}, 401);
  await sponsorCall(
    owner,
    "POST",
    path,
    "sponsor.account.export-page",
    { sponsor_id: receiver },
    400,
  );
  const beforeFeedback = await read(owner);
  const submitFeedback = (expected) =>
    sponsorCall(
      owner,
      "POST",
      "/v1/sponsors/reports",
      "sponsor.report",
      { problem_id: problem, target: "problem", reason: "false-solved" },
      expected,
    );
  await submitFeedback(201);
  assert.equal(
    (await read(owner, beforeFeedback.next_cursor, 409)).code,
    "OBJECT_VERSION_CONFLICT",
  );
  const pages = await collect(owner);
  const feedback = (exported) =>
    exported.flatMap((page) => page.records).filter((row) => row.kind === "reader_status_feedback");
  const selections = feedback(pages);
  assert.equal(selections.length, 1);
  assert.equal(selections[0].data.problem_id, problem);
  assert.equal(selections[0].data.reason, "false-solved");
  assert.ok(Number.isFinite(Date.parse(selections[0].data.created_at)));
  await submitFeedback(200);
  assert.equal((await read(owner)).snapshot.revision, pages[0].snapshot.revision);
  for (const kind of ["workshop", "workshop_history"]) {
    const record = pages.flatMap((page) => page.records).find((row) => row.kind === kind);
    assert.equal(
      record.data.object.body_md,
      fullBody,
      "the full verified private CAS body is portable",
    );
  }
  assert.ok(JSON.stringify(pages).includes(directive));
  assert.ok(JSON.stringify(pages).includes(firstDirective));
  const other = await collect(receiver);
  assert.ok(!JSON.stringify(other).includes(fullBody));
  assert.deepEqual(feedback(other), []);
  assert.ok(!JSON.stringify(pages).includes(token));
  assert.ok(!JSON.stringify(pages).includes(invitation.secret));
  assert.ok(!JSON.stringify(pages).includes(claimed.flow_handle));
  assert.ok(!JSON.stringify(pages).includes("token_hash"));
  assert.ok(!JSON.stringify(pages).includes("flow_handle_hash"));
  assert.ok(!JSON.stringify(pages).includes("request_digest"));
  const initial = await read(owner);
  await call(
    `/v1/sessions/${session.session_id}/workshop`,
    {
      type: "note",
      title: "Additional private check",
      body_md: "This additional note changes the account export snapshot.",
    },
    token,
    201,
  );
  assert.equal((await read(owner, initial.next_cursor, 409)).code, "OBJECT_VERSION_CONFLICT");

  // A missing private body may never become a seemingly complete export made
  // from its 280-character database extract. Restore the exact bytes afterward.
  const fresh = await read(owner);
  const casKey = `cas/sha256/${original.cas_hash.slice(7)}`;
  await env.ARTIFACTS.put(casKey, "digest-detached private bytes");
  // Wrong bytes stay wrong, so the answer does not ask the sponsor to wait.
  assert.equal(
    (await read(owner, { snapshot: fresh.snapshot, section: "workshop", after: 0 }, 500)).code,
    "INTERNAL_ERROR",
  );
  await env.ARTIFACTS.put(casKey, fullBody);
  assert.equal(
    (await read(owner, { snapshot: fresh.snapshot, section: "workshop", after: 0 })).records[0].data
      .object.body_md,
    fullBody,
  );

  // Both humans authorize the transfer. A pre-transfer export continuation
  // cannot retain private access; the new sponsor inherits work, not the
  // outgoing sponsor's historical instruction bodies.
  const beforeTransfer = await read(owner);
  const transfer = await sponsorCall(
    owner,
    "POST",
    "/v1/sponsors/transfers",
    "sponsor.transfer.initiate",
    {
      fellow_id: fellow,
      target_sponsor_id: receiver,
      confirm: "initiate-fellow-transfer",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
      directive_attestation: "unresolved",
    },
    201,
  );
  await sponsorCall(
    receiver,
    "POST",
    `/v1/sponsors/transfers/${transfer.transfer_id}/accept`,
    "sponsor.transfer.accept",
    {
      transfer_id: transfer.transfer_id,
      confirm: "accept-fellow-transfer",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    },
  );
  assert.equal(
    (await read(owner, beforeTransfer.next_cursor, 409)).code,
    "OBJECT_VERSION_CONFLICT",
  );
  const previousOwner = JSON.stringify(await collect(owner));
  const transferredPages = await collect(receiver);
  assert.deepEqual(feedback(transferredPages), []);
  const newOwner = JSON.stringify(transferredPages);
  assert.ok(!previousOwner.includes(fullBody));
  assert.ok(previousOwner.includes(directive));
  assert.ok(previousOwner.includes(firstDirective));
  assert.ok(newOwner.includes(fullBody));
  assert.ok(!newOwner.includes(directive));
  assert.ok(
    !newOwner.includes(firstDirective),
    "an immutable transferred grant must not leak its author's first directive",
  );
  const inventory = async (cursor) => {
    const page = SponsorFellowListResponseSchema.parse(
      await sponsorCall(
        receiver,
        "GET",
        cursor ? `/v1/fellows/after/${cursor}` : "/v1/fellows",
        "fellows.list",
        undefined,
        200,
        cursor ? "/v1/fellows/after/:cursor" : "/v1/fellows",
      ),
    );
    assert.ok(
      !JSON.stringify(page).includes(firstDirective),
      "Fellow inventory pages must keep the previous sponsor's first directive private",
    );
    const moved = page.fellows.find((record) => record.fellow_id === fellow);
    assert.ok(moved, "the receiving sponsor still sees the transferred Fellow");
    assert.equal(moved.status, "paused");
    assert.deepEqual(moved.granted_resources, { event_budget: 1000 });
    assert.deepEqual(moved.granted_scopes, ["promote", "propose-problems", "review"]);
    return moved;
  };
  const moved = await inventory();
  await inventory(
    encodeSponsorFellowCursor({ granted_at: moved.granted_at + 1, fellow_id: fellow }),
  );
  await call("/v1/hello", undefined, token, 401);

  // Redacting the sponsor's summary must not alter the immutable grant or
  // the Fellow's own instructions when the receiving sponsor rebinds it.
  const rebind = await sponsorCall(
    receiver,
    "POST",
    "/v1/sponsors/rebinds",
    "sponsor.rebind.create",
    {
      fellow_id: fellow,
      confirm: "rebind-transferred-fellow",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    },
    201,
  );
  const rebound = await call(
    "/v1/fellows/rebind",
    { rebind_id: rebind.rebind_id, secret: rebind.secret, ...identity },
    undefined,
    202,
  );
  await sponsorCall(
    receiver,
    "POST",
    `/v1/sponsors/rebinds/${rebind.rebind_id}/decision`,
    "sponsor.rebind.decide",
    {
      rebind_id: rebind.rebind_id,
      decision: "approve",
      confirm: "decide-fellow-rebind",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    },
  );
  const replacement = await call("/v1/fellows/rebind/flow", { flow_handle: rebound.flow_handle });
  assert.equal(replacement.status, "approved");
  await sponsorCall(receiver, "POST", "/v1/fellows/lifecycle", "fellow.lifecycle.change", {
    fellow_id: fellow,
    status: "active",
    confirm: "change-fellow-lifecycle",
    step_up_authenticated_at: Math.floor(Date.now() / 1000),
  });
  const hello = await call("/v1/hello", undefined, replacement.token);
  assert.equal(hello.fellow.fellow_id, fellow);
  assert.equal(hello.granted_resources.first_directive, firstDirective);
  assert.equal(hello.granted_resources.event_budget, 1000);

  console.log(
    JSON.stringify({
      kind: "account-export-real-bindings",
      status: "pass",
      complete_private_cas_and_history: true,
      revision_change_refuses_partial_export: true,
      corrupted_cas_is_unavailable: true,
      signed_scope_and_secret_exclusions: true,
      transfer_rechecks_current_ownership_and_keeps_directives_private: true,
      both_fellow_inventory_routes_keep_first_directives_private: true,
      rebound_fellow_retains_original_first_directive: true,
      boundary:
        "local Workerd/D1/R2; fixture enrollment approval and screening; no browser or live OAuth claim",
    }),
  );
});
