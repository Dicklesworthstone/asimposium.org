import assert from "node:assert/strict";

// All scientific objects use production HTTP writes. The only restored rows
// are legacy derived outbox handoffs, copied from those real event envelopes.
export async function outboxFairness({ call, enroll, fixtures, env, userAgent }) {
  const startedAt = performance.now();
  const problem = "P-OUTBOX-FAIRNESS";
  await fixtures.seedProblem(problem);
  const token = await enroll("outbox-author", "usr_outbox_author");
  const session = await call("/v1/sessions", { problem_id: problem, intent: "prove" }, token, 201);
  const path = `/v1/sessions/${session.session_id}`;
  const privateCanary = "OUTBOX_PRIVATE_SCRATCH_MUST_NOT_BE_INDEXED";
  const draft = await call(
    `${path}/workshop`,
    { type: "claim-draft", title: "Divisibility scratch", body_md: privateCanary, relates_to: [] },
    token,
    201,
  );
  const publish = (statement) =>
    call(
      `${path}/promote`,
      {
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement,
        falsifier: "An integer n whose stated multiple is not divisible by two.",
      },
      token,
      201,
    );
  const first = await publish("For every integer n, the integer 2n is divisible by two.");
  const gaps = [];
  // Nine unsupported events exceed one eight-row drain page.
  for (const [index, outcome] of ["closed-by", "withdrawn", "closed-by", "withdrawn"].entries()) {
    const body = {
      target_claim_id: first.claim_id,
      target_version: 1,
      obligation: `Check divisibility for negative integers before ${outcome}.`,
      closes_what: "The unrestricted integer domain of this claim.",
    };
    const key = `outbox-gap-${index}-${outcome}`;
    const gap = await call(`${path}/gaps`, body, token, 201, key);
    assert.deepEqual(await call(`${path}/gaps`, body, token, 200, key), gap);
    const transition = {
      gap_id: gap.gap_id,
      outcome,
      ...(outcome === "closed-by" ? { closed_by: `${first.claim_id}@1` } : {}),
    };
    const closed = await call(`${path}/gaps/close`, transition, token, 201, `${key}-close`);
    assert.deepEqual(
      await call(`${path}/gaps/close`, transition, token, 200, `${key}-close`),
      closed,
    );
    gaps.push(gap);
  }
  const relationBody = {
    kind: "addresses-gap",
    source_claim_id: first.claim_id,
    source_version: 1,
    target: gaps[0].gap_id,
  };
  const relation = await call(`${path}/relations`, relationBody, token, 201, "outbox-relation");
  assert.deepEqual(
    await call(`${path}/relations`, relationBody, token, 200, "outbox-relation"),
    relation,
  );
  const unsupported = (
    await env.DB.prepare(
      "SELECT id, type FROM events WHERE problem_id = ? AND object_kind IN ('gap', 'relation') ORDER BY seq",
    )
      .bind(problem)
      .all()
  ).results;
  assert.deepEqual(
    unsupported.map((event) => event.type),
    [
      "gap.filed",
      "gap.closed-by",
      "gap.filed",
      "gap.withdrawn",
      "gap.filed",
      "gap.closed-by",
      "gap.filed",
      "gap.withdrawn",
      "relation.asserted",
    ],
  );
  const freshJobs = (
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM outbox o JOIN events e ON e.id = o.event_id WHERE e.problem_id = ? AND e.object_kind IN ('gap', 'relation')",
    )
      .bind(problem)
      .first()
  ).n;

  // Restore exactly the unsupported search handoffs emitted by older writers.
  // INSERT OR IGNORE also makes the pre-fix production queue a valid reproduction.
  for (const event of unsupported) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO outbox (event_id, problem_id, kind, dedupe_key, payload_sha256, created_at)
       SELECT id, problem_id, 'search.index', 'search.index:' || id, payload_sha256, ?
       FROM events WHERE id = ?`,
    )
      .bind(new Date().toISOString(), event.id)
      .run();
  }
  const later = await publish("For every integer n, the integer 6n is divisible by two.");
  const outbox = env.KRATER_OUTBOX.get(env.KRATER_OUTBOX.idFromName("krater-outbox-v0"));
  const drain = () =>
    outbox.fetch("https://krater-outbox.internal/drain-now", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": userAgent },
      body: JSON.stringify({}),
    });
  let response;
  try {
    response = await drain();
  } catch (error) {
    const queue = (
      await env.DB.prepare(
        `SELECT e.type, o.state, o.quarantine_code FROM outbox o JOIN events e ON e.id = o.event_id
       WHERE e.problem_id = ? ORDER BY o.id`,
      )
        .bind(problem)
        .all()
    ).results;
    console.log(JSON.stringify({ kind: "outbox-fairness-blocked", queue }));
    throw error;
  }
  const drained = await response.json();
  console.log(
    JSON.stringify({ kind: "outbox-fairness-drain", status: response.status, ...drained }),
  );
  assert.equal(
    response.status,
    200,
    "Unsupported source must be quarantined without blocking valid work",
  );
  assert.equal(freshJobs, 0, "Gap and relation writes must not enqueue claim-only search work");

  // Reconciliation may need the next page; every direct drain remains bounded.
  for (let page = 0; page < 4; page++) {
    const pending = (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM outbox WHERE problem_id = ? AND state = 'pending' AND quarantined_at IS NULL",
      )
        .bind(problem)
        .first()
    ).n;
    if (pending === 0) break;
    const next = await drain();
    assert.equal(next.status, 200);
    const counts = await next.json();
    assert.ok(counts.delivered + counts.quarantined <= 8, "A drain must keep its page bound");
  }

  for (const event of unsupported) {
    const row = await env.DB.prepare(
      "SELECT state, delivered_at, quarantined_at, quarantine_code FROM outbox WHERE event_id = ?",
    )
      .bind(event.id)
      .first();
    assert.equal(row.state, "pending");
    assert.equal(row.delivered_at, null, "Quarantine must never claim a successful effect");
    assert.ok(row.quarantined_at);
    assert.equal(row.quarantine_code, "OUTBOX_PAYLOAD_INVALID");
  }
  const documents = async () =>
    (
      await env.DB.prepare(
        "SELECT claim_id, statement FROM public_claim_fts WHERE problem_id = ? ORDER BY claim_id",
      )
        .bind(problem)
        .all()
    ).results;
  const indexed = await documents();
  assert.deepEqual(
    indexed.map((row) => row.claim_id).sort(),
    [first.claim_id, later.claim_id].sort(),
  );
  assert.ok(!JSON.stringify(indexed).includes(privateCanary));
  assert.equal(
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM outbox WHERE problem_id = ? AND kind = 'search.index' AND state = 'delivered'",
      )
        .bind(problem)
        .first()
    ).n,
    2,
  );
  // Production promotions, not a fixture enqueue, must have produced and
  // delivered exactly one semantic-discovery job per immutable claim version.
  const embedded = (
    await env.DB.prepare(
      `SELECT v.claim_id, v.version, v.model_id, v.model_version, v.event_id,
         e.payload_sha256 = v.payload_sha256 AS digest_bound, o.state
       FROM public_claim_embeddings v
       JOIN events e ON e.id = v.event_id AND e.problem_id = v.problem_id
       JOIN outbox o ON o.event_id = e.id AND o.kind = 'embedding.compute'
       WHERE v.problem_id = ? ORDER BY v.claim_id`,
    )
      .bind(problem)
      .all()
  ).results;
  assert.deepEqual(
    embedded.map((row) => row.claim_id).sort(),
    [first.claim_id, later.claim_id].sort(),
  );
  assert.ok(
    embedded.every(
      (row) => row.version === 1 && row.digest_bound === 1 && row.state === "delivered",
    ),
  );
  assert.ok(
    embedded.every(
      (row) => row.model_id === "local-fixture-hash-embedding" && row.model_version === "v1",
    ),
  );
  const embeddingJobs = (
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM outbox WHERE problem_id = ? AND kind = 'embedding.compute'",
    )
      .bind(problem)
      .first()
  ).n;
  assert.equal(embeddingJobs, 2, "Workshop/gap/relation events cannot request claim inference");
  const ogJobs = (
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM outbox WHERE problem_id = ? AND kind = 'og.invalidate' AND state = 'delivered'",
    )
      .bind(problem)
      .first()
  ).n;
  assert.equal(ogJobs, 2, "Each attributed public claim must enqueue and drain og.invalidate");
  const ogMarker = await env.DB.prepare(
    "SELECT last_invalidated_seq FROM og_invalidation_markers WHERE problem_id = ?",
  )
    .bind(problem)
    .first();
  assert.ok(ogMarker && ogMarker.last_invalidated_seq >= later.seq);
  const enrichJobs = (
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM outbox WHERE problem_id = ? AND kind = 'screening.enrich' AND state = 'delivered'",
    )
      .bind(problem)
      .first()
  ).n;
  assert.equal(
    enrichJobs,
    2,
    "Each attributed public claim must enqueue and drain screening.enrich",
  );
  const enrichRows = (
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM screening_enrichment_records WHERE problem_id = ?",
    )
      .bind(problem)
      .first()
  ).n;
  assert.equal(enrichRows, 2);
  const search = await call("/search.json?q=divisible&kind=claim&limit=50");
  assert.ok(search.items.some((item) => item.problem_id === problem && item.id === later.claim_id));
  assert.equal((await drain()).status, 200);
  assert.deepEqual(
    await documents(),
    indexed,
    "A duplicate drain must retain exactly one document per claim",
  );

  // Restore deterministic derived vectors on the two genuine publications,
  // then replay their real outbox jobs. This exercises the production consumer
  // and recommendation readers, not an external model's semantic accuracy.
  await env.DB.prepare(
    "UPDATE public_claim_embeddings SET dimensions = 2, vector_json = '[1,0]' WHERE problem_id = ?",
  )
    .bind(problem)
    .run();
  await env.DB.prepare(
    "UPDATE outbox SET state = 'pending', delivered_at = NULL WHERE problem_id = ? AND kind = 'embedding.compute'",
  )
    .bind(problem)
    .run();
  for (let page = 0; page < 4; page++) {
    assert.equal((await drain()).status, 200);
    const pending = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM outbox WHERE problem_id = ? AND kind = 'embedding.compute' AND state <> 'delivered'",
    )
      .bind(problem)
      .first();
    if (pending.n === 0) break;
  }
  const livePair = await env.DB.prepare(
    "SELECT source_claim_id, matched_claim_id, similarity FROM public_duplicate_advisories WHERE problem_id = ?",
  )
    .bind(problem)
    .first();
  assert.ok(livePair, "the real DO consumer derives the live pair from retained vectors");
  assert.deepEqual(
    [livePair.source_claim_id, livePair.matched_claim_id].sort(),
    [first.claim_id, later.claim_id].sort(),
  );

  // Deliberately restore obsolete/corrupt derived hints ahead of the valid
  // pair. These are advisory-only negative fixtures, never scientific events;
  // their missing current claim pins must exclude them before the read limit.
  // Lower the live advisory to make all 70 obsolete rows sort ahead of it.
  await env.DB.prepare(
    "UPDATE public_duplicate_advisories SET similarity = 0.91 WHERE problem_id = ?",
  )
    .bind(problem)
    .run();
  const sourceEvent = embedded[0].event_id;
  const advisoryTime = new Date().toISOString();
  await env.DB.batch(
    Array.from({ length: 70 }, (_, index) =>
      env.DB.prepare(
        `INSERT INTO public_duplicate_advisories
          (problem_id, source_claim_id, source_version, matched_claim_id, matched_version,
           similarity, model_id, model_version, source_event_id, created_at)
         VALUES (?, ?, 1, ?, 1, 0.99, 'restored-negative-fixture', 'v1', ?, ?)`,
      ).bind(problem, `C-${9000 + index}`, `C-${9100 + index}`, sourceEvent, advisoryTime),
    ),
  );
  const findDuplicate = (response) =>
    [response.primary_move, ...(response.alternatives ?? [])].find(
      (move) => move?.move === "collapse-duplicate",
    );
  const next = await call(`/v1/p/${problem}/next`, undefined, token);
  const duplicate = findDuplicate(next);
  assert.ok(duplicate, "live semantic discovery survives a full obsolete-advisory page");
  assert.deepEqual(duplicate.refs, [
    problem,
    ...[first.claim_id, later.claim_id].sort().map((id) => `${id}@1`),
  ]);
  const publicNeeds = await call(`/p/${problem}/moves.json`);
  assert.deepEqual(findDuplicate(publicNeeds)?.refs, duplicate.refs);
  const pack = await call(`${path}/pack?profile=working&max_tokens=8000`, undefined, token);
  const moveItem = pack.items.find((item) => item.id === "SYS-working-moves");
  assert.ok(moveItem, "working pack includes the canonical complete move contract");
  assert.deepEqual(findDuplicate(JSON.parse(moveItem.body))?.refs, duplicate.refs);
  assert.ok(!JSON.stringify([next, publicNeeds, pack]).includes("restored-negative-fixture"));

  // The database itself refuses a job kind that no consumer knows, on both
  // ways in, and leaves the queue as it was.
  const queue = async (id) =>
    (
      await env.DB.prepare(
        "SELECT id, event_id, kind, dedupe_key, state FROM outbox WHERE problem_id = ? ORDER BY id",
      )
        .bind(id)
        .all()
    ).results;
  const queueBefore = await queue(problem);
  const refusedKinds = ["og_invalidate", "claim.unknown"];
  for (const kind of refusedKinds) {
    await assert.rejects(
      env.DB.prepare(
        `INSERT INTO outbox (event_id, problem_id, kind, dedupe_key, payload_sha256, created_at)
         SELECT id, problem_id, ?, ? || ':' || id, payload_sha256, ? FROM events WHERE id = ?`,
      )
        .bind(kind, kind, new Date().toISOString(), sourceEvent)
        .run(),
      /INVALID_OUTBOX_KIND/,
      `INSERT of ${kind}`,
    );
    await assert.rejects(
      env.DB.prepare("UPDATE outbox SET kind = ? WHERE event_id = ? AND kind = 'og.invalidate'")
        .bind(kind, sourceEvent)
        .run(),
      /INVALID_OUTBOX_KIND/,
      `UPDATE to ${kind}`,
    );
  }
  assert.deepEqual(await queue(problem), queueBefore);

  // A problem that is still a private draft hands nothing to any consumer.
  const privateProblem = "P-OUTBOX-PRIVATE-DRAFT";
  await fixtures.seedProblem(privateProblem);
  const privateSession = await call(
    "/v1/sessions",
    { problem_id: privateProblem, intent: "prove" },
    token,
    201,
  );
  const privatePath = `/v1/sessions/${privateSession.session_id}`;
  const privateDraft = await call(
    `${privatePath}/workshop`,
    { type: "claim-draft", title: "Private draft", body_md: privateCanary, relates_to: [] },
    token,
    201,
  );
  await env.DB.prepare("UPDATE problems SET status = 'private-draft' WHERE id = ?")
    .bind(privateProblem)
    .run();
  const refusedPromotion = await call(
    `${privatePath}/promote`,
    {
      workshop_id: privateDraft.workshop_id,
      kind: "conjecture",
      statement: "For every integer n, the integer 10n is divisible by two.",
      falsifier: "An integer n whose stated multiple is not divisible by two.",
    },
    token,
    422,
  );
  assert.equal(refusedPromotion.code, "CLAIMS_BOARD_LOCKED");
  assert.deepEqual(await queue(privateProblem), []);

  const delivered = {};
  for (const row of await queue(problem)) {
    if (row.state === "delivered") delivered[row.kind] = (delivered[row.kind] ?? 0) + 1;
  }
  console.log(
    JSON.stringify({
      facility: "OPS.2a",
      stage: "outbox-fairness",
      kind: "outbox-fairness-real-bindings",
      status: "pass",
      duration_ms: Math.round(performance.now() - startedAt),
      delivered_jobs: delivered,
      refused_kinds: refusedKinds,
      private_draft_jobs: 0,
      unsupported_events: unsupported.length,
      fresh_unsupported_jobs: freshJobs,
      indexed_claims: indexed.length,
      embedded_claims: embedded.length,
      obsolete_advisories_excluded: 70,
      live_semantic_pair_surfaces: ["next", "public-moves", "working-pack"],
      fixtures:
        "sponsor enrollment, empty problem, classifier decisions, deterministic embedding provider, retained-vector replay, restored legacy outbox handoffs and obsolete advisory metadata",
    }),
  );
}
