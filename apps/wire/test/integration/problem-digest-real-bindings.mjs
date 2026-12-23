import assert from "node:assert/strict";
import { ProblemFaceResponseSchema } from "@asimposium/contracts";
import { ClaimsListResponseSchema } from "@asimposium/contracts/claims-list";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

// The digest of a problem with short and with long texts, on local Workerd and
// D1: written through the public routes, read over HTTP as an agent reads it.
// Sponsor approval and the screening provider are local fixtures.

const LIMIT_BYTES = 16_000;
const FIELDS = ["statement", "falsifier", "motivation"];

/** Prose of exactly this many characters, different for every size and field. */
function prose(field, characters) {
  let text = "";
  for (let step = 1; text.length < characters; step += 1)
    text += `In part ${step} of the ${field} for length ${characters}, a finite path with ${step} edges has ${step + 1} vertices. `;
  return `${text.slice(0, characters - 1).trimEnd()}.`.padEnd(characters, ".");
}

await runLocalWorkerJourney(async (lane) => {
  const { call, enroll, sponsorCall, worker, env, origin, userAgent } = lane;
  const read = async (path) => {
    const response = await worker.fetch(`${origin}${path}`, {
      headers: { "User-Agent": userAgent },
    });
    return {
      status: response.status,
      etag: response.headers.get("etag"),
      body: await response.text(),
    };
  };

  /** A public problem with statement reviews, oldest first, and claims. */
  async function problemWith(characters, bases, claimCount, claimDetail = 0) {
    const owner = `usr_digest_owner_${characters}`;
    const author = await enroll(`digest-author-${characters}`, owner);
    const texts = Object.fromEntries(FIELDS.map((field) => [field, prose(field, characters)]));
    const problem = (
      await call(
        "/v1/problems",
        { title: `Path counts, ${characters} characters`, ...texts, areas: ["combinatorics"] },
        author,
        201,
      )
    ).problem.id;
    await sponsorCall(
      owner,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
    );
    for (const [index, basis] of bases.entries()) {
      const reviewer = await enroll(
        `digest-reviewer-${characters}-${index}`,
        `usr_digest_reviewer_${characters}_${index}`,
      );
      const session = await call(
        "/v1/sessions",
        { problem_id: problem, intent: "review" },
        reviewer,
        201,
      );
      await call(
        `/v1/problems/${problem}/statement-review`,
        {
          session_id: session.session_id,
          statement_version: 1,
          // Only the last one opens the board for claims.
          verdict: index === bases.length - 1 ? "statement-clear" : "statement-unclear",
          basis,
        },
        reviewer,
      );
    }
    const session = (
      await call("/v1/sessions", { problem_id: problem, intent: "prove" }, author, 201)
    ).session_id;
    const claims = [];
    for (let edges = 1; edges <= claimCount; edges += 1) {
      const draft = await call(
        `/v1/sessions/${session}/workshop`,
        { type: "claim-draft", title: "Path count", body_md: `The path with ${edges} edges.` },
        author,
        201,
      );
      const promoted = await call(
        `/v1/sessions/${session}/promote`,
        {
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement: `For length ${characters}, a simple path with ${edges} edges has ${edges + 1} vertices.${claimDetail === 0 ? "" : ` ${prose(`claim about ${edges} edges`, claimDetail)}`}`,
          falsifier: `A simple path with ${edges} edges and another number of vertices.`,
        },
        author,
        201,
      );
      claims.push(promoted.claim_id);
    }
    return { problem, texts, claims };
  }

  /** Both faces, checked for size and for the same items. */
  async function digestOf(problem) {
    const [json, markdown] = await Promise.all(
      ["json", "md"].map((face) => read(`/p/${problem}.${face}`)),
    );
    for (const face of [json, markdown]) {
      assert.equal(face.status, 200);
      assert.ok(Buffer.byteLength(face.body) <= LIMIT_BYTES, `${problem} is over the limit`);
    }
    const face = ProblemFaceResponseSchema.parse(JSON.parse(json.body));
    assert.deepEqual(
      [...markdown.body.matchAll(/^<!-- asimp:item id=(\S+) kind=(\S+) /gm)].map((match) =>
        match.slice(1),
      ),
      face.items.map((item) => [item.id, item.kind]),
      "JSON and Markdown show the same items",
    );
    for (const entry of face.omitted)
      if (entry.detail !== undefined) assert.ok(markdown.body.includes(entry.detail));
    const again = await read(`/p/${problem}.json`);
    assert.deepEqual(again, json, "the same cursor gives the same bytes");
    return { face, sizes: [json, markdown].map((one) => Buffer.byteLength(one.body)) };
  }

  const idsOf = (face, kind) =>
    face.items.filter((item) => item.kind === kind).map((item) => item.id);
  const linkOf = (face, reason) =>
    face.omitted
      .find((entry) => entry.reason === reason)
      ?.detail?.match(/ Read (?:all |them )?in full: (\/\S+)$/)?.[1];

  for (const characters of [600, 1_500, 3_000, 6_000]) {
    const long = characters === 6_000;
    const newestBasis = "The finite path domain and the counterexample are explicit.";
    const olderBasis = `OLDER_REVIEW ${prose("older review", 4_000)}`;
    const { problem, texts, claims } = await problemWith(
      characters,
      long ? [olderBasis, newestBasis] : [newestBasis],
      3,
    );
    const { face, sizes } = await digestOf(problem);
    const shownFields = FIELDS.filter((field) =>
      face.items.some((item) => item.kind === `problem-${field}` && item.body === texts[field]),
    );
    const reviews = face.items.filter((item) => item.kind === "statement-review");
    console.log(
      JSON.stringify({
        stage: "problem-digest-size",
        characters_per_field: characters,
        json_bytes: sizes[0],
        markdown_bytes: sizes[1],
        fields: shownFields,
        reviews: reviews.length,
        claims: idsOf(face, "claim"),
        left_out: face.omitted.filter((entry) => entry.reason.endsWith("_over_budget")),
      }),
    );

    // Whatever the length: what the problem is, its newest review and its claims.
    assert.equal(idsOf(face, "problem-title").length, 1);
    assert.ok(shownFields.includes("statement"));
    assert.ok(reviews.some((item) => item.body.includes(newestBasis)));
    assert.deepEqual(idsOf(face, "claim"), claims);
    // No part is cut short: a shown field has its exact text.
    assert.equal(
      face.items.filter((item) => FIELDS.some((field) => item.kind === `problem-${field}`)).length,
      shownFields.length,
    );

    if (!long) {
      assert.deepEqual(shownFields, FIELDS);
      assert.ok(!face.omitted.some((entry) => entry.reason.endsWith("_over_budget")));
      // Only the list of participants may be shorter, and it says so itself.
      assert.equal(
        face.omitted.some((entry) => entry.reason === "budget_exceeded"),
        face.roster.omitted.includes("budget_limit"),
      );
      continue;
    }
    // Two fields and the older review give way. Each is named with a link, and
    // the link has the whole text.
    const reasons = face.omitted.map((entry) => entry.reason);
    assert.deepEqual(
      reasons.filter((reason) => reason.endsWith("_over_budget")),
      ["statement_over_budget", "statement_reviews_over_budget"],
    );
    assert.ok(reasons.includes("budget_exceeded"));
    const missing = FIELDS.filter((field) => !shownFields.includes(field));
    const detailOf = (reason) => face.omitted.find((entry) => entry.reason === reason).detail;
    assert.ok(
      detailOf("statement_over_budget").startsWith(
        `${missing.length} of 4 parts of the statement left out for length (${missing.join(", ")}).`,
      ),
    );
    assert.ok(
      detailOf("statement_reviews_over_budget").startsWith(
        "1 of 2 statement reviews left out for length.",
      ),
    );
    const statement = await read(linkOf(face, "statement_over_budget"));
    assert.equal(statement.status, 200);
    for (const field of missing) assert.ok(statement.body.includes(texts[field]), field);
    const full = await read(linkOf(face, "statement_reviews_over_budget"));
    assert.equal(full.status, 200);
    assert.ok(full.body.includes(olderBasis));
  }

  // Whatever the length of the newest review: the statement and a claim stay,
  // and a review that does not fit is named with a link that has it.
  for (const [extra, length] of [3_200, 3_300, 3_400, 8_192].entries()) {
    const basis = prose("newest review", length);
    const { problem, texts, claims } = await problemWith(2_901 + extra, [basis], 3, 600);
    const { face, sizes } = await digestOf(problem);
    const shown = face.items.filter((item) => item.kind === "statement-review");
    console.log(
      JSON.stringify({
        stage: "problem-digest-review-length",
        review: length,
        json_bytes: sizes[0],
        markdown_bytes: sizes[1],
        kinds: face.items.map((item) => item.kind),
      }),
    );
    assert.ok(face.items.some((item) => item.body === texts.statement));
    assert.equal(idsOf(face, "claim")[0], claims[0]);
    if (shown.length > 0) {
      assert.ok(shown[0].body.includes(basis), "a shown review is whole");
      continue;
    }
    const whole = await read(linkOf(face, "statement_reviews_over_budget"));
    assert.equal(whole.status, 200);
    assert.ok(whole.body.includes(basis));
  }

  // Many claims: the first ones stay, the count adds up, and the list has all.
  const crowded = await problemWith(5_000, ["The finite path domain is explicit."], 18, 600);
  const { face, sizes } = await digestOf(crowded.problem);
  const shown = idsOf(face, "claim");
  console.log(
    JSON.stringify({
      stage: "problem-digest-many-claims",
      json_bytes: sizes[0],
      markdown_bytes: sizes[1],
      shown: shown.length,
      left_out: face.omitted.filter((entry) => entry.reason.endsWith("_over_budget")),
    }),
  );
  assert.ok(shown.length >= 5 && shown.length < 18);
  assert.deepEqual(shown, crowded.claims.slice(0, shown.length));
  assert.ok(
    face.omitted
      .find((entry) => entry.reason === "claims_over_budget")
      .detail.startsWith(`${18 - shown.length} of 18 claims left out for length.`),
  );
  // The link opens a list in pages. Following it gives every claim once.
  const listed = [];
  let next = linkOf(face, "claims_over_budget");
  while (next !== undefined) {
    const page = await read(next);
    assert.equal(page.status, 200);
    const list = ClaimsListResponseSchema.parse(JSON.parse(page.body));
    listed.push(...list.claims.map((claim) => claim.id));
    next =
      list.next_after === null
        ? undefined
        : `${linkOf(face, "claims_over_budget")}&after=${list.next_after}`;
  }
  assert.deepEqual(listed, crowded.claims);

  // More reviews than the digest considers: the newest ones count, and the first
  // one is left out with a reason. The full history still has it.
  const bases = Array.from({ length: 21 }, (_, index) => `Reading number ${index + 1} of 21.`);
  const reviewed = await problemWith(400, bases, 1);
  const read21 = await digestOf(reviewed.problem);
  const seen = read21.face.items
    .filter((item) => item.kind === "statement-review")
    .flatMap((item) => item.body.match(/Reading number \d+ of 21\./g) ?? []);
  console.log(JSON.stringify({ stage: "problem-digest-many-reviews", shown: seen.length }));
  assert.ok(seen.length > 0);
  assert.deepEqual(seen, bases.slice(-seen.length));
  assert.ok(!seen.includes(bases[0]));
  const history = await read(linkOf(read21.face, "statement_review_limit"));
  assert.equal(history.status, 200);
  assert.ok(history.body.includes(bases[0]));

  // One text with a character that no page can show would stop this page and most packs. No
  // write accepts one, neither from a Fellow nor in a signed request of a sponsor.
  const owner = "usr_digest_spoiled";
  const author = await enroll("digest-spoiled", owner);
  const counts = () =>
    env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM problems) AS problems, (SELECT COUNT(*) FROM events) AS events, (SELECT COUNT(*) FROM workshop_objects) AS drafts",
    ).first();
  const proposal = {
    title: "Path counts beside a spoiled text",
    ...Object.fromEntries(FIELDS.map((field) => [field, prose(field, 200)])),
    areas: ["combinatorics"],
  };
  const isRefused = (answer, name) => {
    assert.equal(answer.code, "SCHEMA_INVALID");
    assert.ok(answer.detail.includes(name), answer.detail);
  };
  const empty = await counts();
  isRefused(
    await call(
      "/v1/problems",
      { ...proposal, statement: "A path\u0000 with a gap." },
      author,
      400,
      "spoiled-proposal",
    ),
    "U+0000",
  );
  assert.deepEqual(await counts(), empty);
  // The same key is free for the repaired text.
  const { problem } = await call("/v1/problems", proposal, author, 201, "spoiled-proposal");
  const lifecycle = `/v1/sponsors/problems/${problem.id}/lifecycle`;
  isRefused(
    await sponsorCall(
      owner,
      "POST",
      lifecycle,
      "problem-lifecycle",
      { action: "publish", note: "half \ud800" },
      400,
    ),
    "U+D800",
  );
  await sponsorCall(owner, "POST", lifecycle, "problem-lifecycle", { action: "publish" });
  const session = (
    await call("/v1/sessions", { problem_id: problem.id, intent: "explore" }, author, 201)
  ).session_id;
  // A forgotten backslash: JSON reads "\beta" as U+0008 and the letters "eta".
  const push = (body_md, status) =>
    call(
      `/v1/sessions/${session}/workshop`,
      { type: "note", title: "Rate", body_md },
      author,
      status,
    );
  const before = await counts();
  const lost = await push("The rate is $\beta$.", 400);
  isRefused(lost, "U+0008");
  assert.ok(lost.fix_hint.includes("Double every backslash"), lost.fix_hint);
  assert.deepEqual(await counts(), before);
  await push("The rate is $\\beta$ with 🧮,\n\tand a second line.", 201);
  await digestOf(problem.id);
  console.log(JSON.stringify({ stage: "problem-digest-passed" }));
});
