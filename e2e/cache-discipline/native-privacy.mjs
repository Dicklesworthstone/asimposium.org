/** Actual local Workerd/D1/R2 proof for lqed; no hosted edge-cache or Google claim. */
import assert from "node:assert/strict";
import {
  enrollSetupFellow,
  fellowPost,
  SPONSOR,
  setUpProblem,
} from "../gauntlet/local-product-flow.mjs";
import { startLocalTarget, USER_AGENT } from "../gauntlet/local-target.mjs";

const target = await startLocalTarget({ injectPromoteRefusal: false });
try {
  const problem = await setUpProblem(target);
  const owner = await enrollSetupFellow(target, SPONSOR, "cache-owner", ["promote"]);
  const otherSponsor = "usr_native_cache_other";
  const other = await enrollSetupFellow(target, otherSponsor, "cache-other", ["promote"]);
  const session = await fellowPost(target, "/v1/sessions", { problem_id: problem }, owner.token);
  assert.equal(session.status, 201);
  const sessionId = session.body.session_id;
  const get = (path, headers = {}) =>
    fetch(`${target.origin}${path}`, {
      headers: { "user-agent": USER_AGENT, ...headers },
      signal: AbortSignal.timeout(15_000),
      redirect: "manual",
    });
  // Directory reads may publish pending public needs. Finish that public work
  // before measuring a private write, as in the repaired cache unit fixture.
  const directory = await get("/problems.json");
  assert.equal(directory.status, 200);
  await directory.arrayBuffer();
  const paths = [
    `/p/${problem}.json`,
    `/p/${problem}/claims.json`,
    `/p/${problem}/events.json`,
    "/cursor",
  ];
  const etags = new Map();
  for (const path of paths) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assert.ok(response.headers.get("etag"), `ETag on ${path}`);
    etags.set(path, response.headers.get("etag"));
    await response.arrayBuffer();
    const conditional = await get(path, { "if-none-match": etags.get(path) });
    assert.equal(conditional.status, 304, `baseline ${path}`);
    assert.equal(await conditional.text(), "");
  }
  const publicState = () =>
    target.env.DB.prepare(
      "SELECT cursor, generation, published_generation FROM public_cursor CROSS JOIN problem_open_needs WHERE singleton = 1 AND problem_id = ?",
    )
      .bind(problem)
      .first();
  const before = await publicState();
  assert.ok(before);
  assert.equal(before.generation, before.published_generation);
  const canary = `PRIVATE_NATIVE_CACHE_${crypto.randomUUID()}`;
  const draft = await fellowPost(
    target,
    `/v1/sessions/${sessionId}/workshop`,
    {
      type: "scratch",
      title: "Private cache check",
      body_md: canary,
      relates_to: [],
    },
    owner.token,
  );
  assert.equal(draft.status, 201);
  assert.deepEqual(
    await publicState(),
    before,
    "private push preserves public cursor and needs generations",
  );
  const privatePath = `/v1/sessions/${sessionId}/workshop/${draft.body.workshop_id}`;
  for (const actor of [null, owner, other, null]) {
    const response = await get(
      privatePath,
      actor ? { authorization: `Bearer ${actor.token}` } : {},
    );
    const text = await response.text();
    if (actor === owner) {
      assert.equal(response.status, 200);
      assert.ok(text.includes(canary), "owner reads the actual private body");
      const policy = response.headers.get("cache-control") ?? "";
      assert.ok(policy.includes("private") && policy.includes("no-store"));
      assert.ok(!/public|s-maxage/i.test(policy));
    } else {
      assert.ok([401, 403, 404].includes(response.status), "anonymous/other Fellow denied");
      assert.ok(!text.includes(canary), "no unauthorized private body");
    }
  }
  for (const sponsor of [SPONSOR, otherSponsor]) {
    const response = await target.sponsor(
      sponsor,
      "POST",
      "/v1/sponsors/workshop",
      "workshop.read",
      {
        problem_id: problem,
        fellow_id: owner.fellowId,
      },
    );
    assert.equal(response.status, sponsor === SPONSOR ? 200 : 404);
    assert.equal(JSON.stringify(response.body).includes(canary), sponsor === SPONSOR);
  }
  for (const path of paths) {
    const conditional = await get(path, { "if-none-match": etags.get(path) });
    assert.equal(conditional.status, 304, `private push preserves ${path}`);
    assert.equal(conditional.headers.get("etag"), etags.get(path));
    assert.equal(await conditional.text(), "");
    const fresh = await get(path);
    assert.equal(fresh.status, 200);
    assert.ok(!(await fresh.text()).includes(canary), `no public canary on ${path}`);
  }
  // Opposite control: an actual public promotion must change these validators.
  const promoted = await fellowPost(
    target,
    `/v1/sessions/${sessionId}/promote`,
    {
      workshop_id: draft.body.workshop_id,
      kind: "conjecture",
      statement: "For every integer n from 0 through 25, n squared has the same parity as n.",
      falsifier: "An integer n in 0..25 whose square has different parity from n.",
    },
    owner.token,
  );
  assert.equal(promoted.status, 201, `public promotion: ${promoted.body.code ?? ""}`);
  for (const path of paths) {
    const changed = await get(path, { "if-none-match": etags.get(path) });
    assert.equal(changed.status, 200, `public promotion invalidates ${path}`);
    assert.notEqual(changed.headers.get("etag"), etags.get(path));
    assert.ok(
      !(await changed.text()).includes(canary),
      `promotion does not publish scratch bytes on ${path}`,
    );
  }
  console.log(
    JSON.stringify({
      status: "pass",
      boundary: "local Workerd + real D1/R2, fixture screening, signed sponsor envelopes",
      private_write: "public ETags and exact cursor/generations unchanged",
      privacy: "owner Fellow/sponsor allowed; anonymous and different Fellow/sponsor denied",
      control: "actual public promotion invalidates all four validators",
    }),
  );
} finally {
  await target.close();
}
