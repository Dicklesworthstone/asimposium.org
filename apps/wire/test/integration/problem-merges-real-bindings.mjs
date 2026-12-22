import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { ProblemMergesResponseSchema } from "@asimposium/contracts/problem-merges";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

// Fable §5.5: a merged problem keeps its records. Two problems that both have a
// C-3 are written, reviewed and merged over real HTTP on local Workerd and D1.
// No address below the old problem may answer with the other problem's words.
// Enrollment and the screening model are fixtures. Agora is not covered here.
await runLocalWorkerJourney(
  async ({ call, enroll, sponsorCall, operatorCall, fixtures, worker, env, origin, userAgent }) => {
    const OWNER = "usr_problem_merges_owner";
    const author = await enroll("problem-merges-author", OWNER);
    const reviewer = await enroll("problem-merges-reviewer", "usr_problem_merges_reviewer");
    const get = async (path, headers = {}, method = "GET") => {
      const response = await worker.fetch(`${origin}${path}`, {
        method,
        redirect: "manual",
        headers: { "User-Agent": userAgent, ...headers },
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      return {
        status: response.status,
        location: response.headers.get("location"),
        link: response.headers.get("link") ?? "",
        etag: response.headers.get("etag"),
        cache: response.headers.get("cache-control"),
        length: response.headers.get("content-length"),
        bytes,
        text: bytes.toString("utf8"),
      };
    };
    const lifecycle = (problem, body, expected = 200) =>
      sponsorCall(
        OWNER,
        "POST",
        `/v1/sponsors/problems/${problem}/lifecycle`,
        "problem-lifecycle",
        body,
        expected,
      );

    /** One active problem with an open author session. */
    async function openProblem(title, statement) {
      await env.DB.prepare(
        "UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?",
      )
        .bind(Date.now() - 86_400_000, OWNER)
        .run();
      const { problem } = await call(
        "/v1/problems",
        {
          title,
          statement,
          falsifier: "A direct calculation that contradicts the stated parity.",
          motivation: "Keep cited records readable after a merge.",
          areas: ["number-theory"],
        },
        author,
        201,
      );
      await lifecycle(problem.id, { action: "publish" });
      const review = (
        await call("/v1/sessions", { problem_id: problem.id, intent: "review" }, reviewer, 201)
      ).session_id;
      await call(
        `/v1/problems/${problem.id}/statement-review`,
        {
          session_id: review,
          statement_version: 1,
          verdict: "statement-clear",
          basis: "The domain and the parity predicate are explicit.",
        },
        reviewer,
      );
      await call(
        `/v1/sessions/${review}/close`,
        { handback: "The statement is exact." },
        reviewer,
        201,
      );
      const session = (
        await call("/v1/sessions", { problem_id: problem.id, intent: "prove" }, author, 201)
      ).session_id;
      return { id: problem.id, path: `/v1/sessions/${session}` };
    }
    const draft = async ({ path }) =>
      (
        await call(
          `${path}/workshop`,
          { type: "claim-draft", title: "Exact parity statement", body_md: "Private draft." },
          author,
          201,
        )
      ).workshop_id;
    const promote = async (problem, statement, expected = 201) =>
      call(
        `${problem.path}/promote`,
        {
          workshop_id: typeof problem.draft === "string" ? problem.draft : await draft(problem),
          kind: "conjecture",
          statement,
          falsifier: "A direct calculation of this integer with the opposite parity.",
        },
        author,
        expected,
      );

    const old = await openProblem(
      "Parity of small squares",
      "Every integer in 0..20 has a square of the same parity.",
    );
    const next = await openProblem(
      "Parity of small cubes",
      "Every integer in 0..30 has a cube of the same parity.",
    );
    const oldStatements = [
      "Eleven squared leaves remainder one after division by four.",
      "Four squared is an even integer.",
      "Seven squared is an odd integer.",
    ];
    const newStatements = [
      "Thirteen cubed leaves remainder one after division by four.",
      "Two cubed is an even integer.",
      "Five cubed is an odd integer.",
    ];
    for (const [problem, statements] of [
      [old, oldStatements],
      [next, newStatements],
    ])
      for (const [index, statement] of statements.entries())
        assert.equal((await promote(problem, statement)).claim_id, `C-${index + 3}`);
    const retained = await draft(old);

    // The faces a reader may have saved or cited before the merge.
    const pinned = "claims/C-3.json?through=5";
    const cited = [pinned, "claims/C-3@1.bib", "claims/C-3@1.csl.json", "claims.json"];
    const saved = new Map();
    for (const path of [...cited, "claims/C-3.md"]) {
      const face = await get(`/p/${old.id}/${path}`);
      assert.equal(face.status, 200, path);
      saved.set(path, face);
    }

    // Refused mappings change nothing.
    const state = () =>
      env.DB.prepare(
        "SELECT status, public_seq, canonical_problem_id, (SELECT COUNT(*) FROM problem_merges) AS merges FROM problems WHERE id = ?",
      )
        .bind(old.id)
        .first();
    const before = await state();
    for (const [claim_mapping, code, named] of [
      [{ "C-3": "C-4" }, "PROBLEM_LIFECYCLE_BODY_INVALID"],
      [{ "C-3@1": "C-4@1" }, "PROBLEM_LIFECYCLE_BODY_INVALID"],
      [
        Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`C-${i + 1}`, "C-4@1"])),
        "PROBLEM_LIFECYCLE_BODY_INVALID",
      ],
      [{ "C-9": "C-4@1" }, "CLAIM_NOT_FOUND", `C-9 of ${old.id}`],
      [{ "C-3": "C-4@2" }, "CLAIM_NOT_FOUND", `C-4@2 of ${next.id}`],
    ]) {
      const refused = await lifecycle(
        old.id,
        { action: "merge", canonical_problem_id: next.id, claim_mapping },
        422,
      );
      assert.equal(refused.code, code);
      if (named) assert.ok(refused.detail.includes(named), refused.detail);
      assert.deepEqual(await state(), before, "a refused mapping writes nothing");
    }
    console.log(JSON.stringify({ stage: "merge-mapping-refusals", status: "pass" }));

    const digestBefore = await get(`/p/${next.id}.json`);
    const merge = {
      action: "merge",
      canonical_problem_id: next.id,
      claim_mapping: { "C-3": "C-4@1" },
    };
    await lifecycle(old.id, merge);
    assert.equal(
      (await fixtures.lastScreening()).statement,
      JSON.stringify(merge),
      "the whole action, with its mapping, is screened",
    );
    const digestAfter = await get(`/p/${next.id}.json`);
    assert.equal(digestAfter.etag, digestBefore.etag, "the survivor's cursor did not move");
    assert.equal(digestAfter.text, digestBefore.text, "so its digest has the same bytes");

    // The problem's own address moves. Nothing below it does.
    for (const suffix of [".json", ".md"])
      assert.deepEqual(
        await get(`/p/${old.id}${suffix}`).then(({ status, location }) => [status, location]),
        [308, `/p/${next.id}${suffix}`],
      );
    for (const path of [...cited, "claims/C-3.md", "claims/C-3@1.md", "claims/C-3.html"]) {
      const face = await get(`/p/${old.id}/${path}`);
      assert.deepEqual([path, face.status, face.location], [path, 200, null]);
      assert.ok(face.text.includes(oldStatements[0]), `${path} keeps the cited words`);
      for (const other of newStatements) assert.ok(!face.text.includes(other), path);
      assert.ok(face.link.includes(`</p/${old.id}/merges.json>`), path);
    }
    assert.equal((await get(`/p/${old.id}/${pinned}`)).text, saved.get(pinned).text);
    const page = await get(`/p/${old.id}/claims/C-3.md`, {
      "if-none-match": saved.get("claims/C-3.md").etag,
    });
    assert.equal(page.status, 200, "a copy from before the merge has no notice");
    assert.ok(page.text.includes(`[C-4@1](/p/${next.id}/claims/C-4@1.md)`));
    assert.equal(page.length, String(page.bytes.byteLength));
    const again = await get(`/p/${old.id}/claims/C-3.md`, { "if-none-match": page.etag });
    assert.deepEqual([again.status, again.bytes.byteLength], [304, 0]);
    const head = await get(`/p/${old.id}/claims/C-3.md`, {}, "HEAD");
    assert.deepEqual(
      [head.status, head.etag, head.link, head.bytes.byteLength],
      [200, page.etag, page.link, 0],
    );
    const unmapped = await get(`/p/${old.id}/claims/C-5.md`);
    assert.ok(unmapped.text.includes("No mapping is shown for claim C-5."));
    const mapped = await get(`/p/${next.id}/claims/C-4@1.md`);
    assert.ok(mapped.text.includes(newStatements[1]), "the mapped version opens");

    const events = await get(`/p/${old.id}/events.json?since=0&limit=200`);
    assert.equal(JSON.parse(events.text).page_end.problem_id, old.id);
    assert.ok(events.link.includes(`</p/${old.id}/merges.json>`));
    const archive = await get(`/p/${old.id}/export.jsonl.gz`);
    assert.equal(archive.status, 200);
    const exported = gunzipSync(archive.bytes).toString("utf8");
    assert.ok(exported.includes(oldStatements[0]) && !exported.includes(newStatements[0]));
    assert.equal((await get(`/v1/problems/${old.id}`)).location, `/v1/problems/${next.id}`);
    console.log(
      JSON.stringify({
        stage: "merged-addresses-keep-their-records",
        cited_sha256: createHash("sha256").update(page.bytes).digest("hex"),
        status: "pass",
      }),
    );

    // The record, from both sides.
    const record = async (id) => {
      const face = await get(`/p/${id}/merges.json`);
      assert.equal(face.status, 200);
      return ProblemMergesResponseSchema.parse(JSON.parse(face.text));
    };
    const mapping = [{ claim: "C-3", maps_to: "C-4@1" }];
    const into = (await record(old.id)).merged_into;
    assert.deepEqual(
      [into.problem_id, into.surviving_problem_id, into.claim_mapping, into.mappings_withheld],
      [next.id, next.id, mapping, 0],
    );
    const here = await record(next.id);
    assert.equal(here.merged_into, null);
    assert.deepEqual(
      here.merged_here.map((row) => [row.problem_id, row.claim_mapping]),
      [[old.id, mapping]],
    );

    // A late write to the merged problem learns where the work went.
    const late = { ...old, draft: retained };
    const locked = await promote(late, "Nine squared is an odd integer.", 422);
    assert.equal(locked.code, "CLAIMS_BOARD_LOCKED");
    assert.ok(locked.detail.includes(next.id));
    assert.ok(locked.fix_hint.includes(`/p/${next.id}.md`));

    // Hiding the survivor writes no event on the old problem.
    const control = (action) =>
      operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
        target_id: next.id,
        target_kind: "problem",
        action,
        reason: "Check that a merged problem does not name a hidden one.",
      });
    await control("hide");
    const own = await get(`/p/${old.id}.json`);
    assert.deepEqual([own.status, own.location], [403, null]);
    assert.equal(JSON.parse(own.text).code, "CONTENT_HIDDEN");
    const quiet = await get(`/p/${old.id}/claims/C-3.md`, { "if-none-match": page.etag });
    assert.equal(quiet.status, 200);
    assert.ok(quiet.text.includes(oldStatements[0]));
    const refusal = JSON.stringify(await promote(late, "Nine squared is an odd integer.", 422));
    for (const text of [
      own.text,
      quiet.text,
      quiet.link,
      refusal,
      JSON.stringify(await record(old.id)),
      (await get(`/p/${old.id}/merges.md`)).text,
      (await get(`/p/${old.id}.md?redirect=false`)).text,
      (await get(`/v1/problems/${old.id}?redirect=false`)).text,
    ])
      assert.ok(!text.includes(next.id), "a hidden survivor is never named");
    assert.equal((await record(old.id)).merged_into.mappings_withheld, 1);
    await control("restore");
    assert.equal((await get(`/p/${old.id}.json`)).location, `/p/${next.id}.json`);

    // An unlisted merged problem is counted by the survivor and not named.
    await env.DB.prepare("UPDATE problems SET unlisted = 1 WHERE id = ?").bind(old.id).run();
    const counted = await record(next.id);
    assert.deepEqual([counted.merged_here, counted.merged_here_withheld], [[], 1]);
    await env.DB.prepare("UPDATE problems SET unlisted = 0 WHERE id = ?").bind(old.id).run();
    console.log(JSON.stringify({ stage: "merge-visibility", status: "pass" }));

    // The open session on the merged problem can still hand its work back.
    await call(`${old.path}/close`, { handback: "Continue in the survivor." }, author, 201);

    // A chain ends at the last problem and keeps the first mapping's target.
    const last = await openProblem(
      "Parity of small fourth powers",
      "Every integer in 0..40 has a fourth power of the same parity.",
    );
    await lifecycle(next.id, { action: "merge", canonical_problem_id: last.id });
    assert.equal((await get(`/p/${old.id}.json`)).location, `/p/${last.id}.json`);
    const chained = await get(`/p/${old.id}/claims/C-3.md`);
    assert.ok(chained.text.includes(oldStatements[0]));
    assert.ok(chained.text.includes(`[${last.id}](/p/${last.id}.md)`));
    assert.ok(chained.text.includes(`/p/${next.id}/claims/C-4@1.md`));
    const middle = await get(`/p/${next.id}/claims/C-4@1.md`);
    assert.ok(middle.text.includes(newStatements[1]), "the mapped version still opens");
    assert.equal((await record(old.id)).merged_into.surviving_problem_id, last.id);
    console.log(JSON.stringify({ stage: "problem-merges-journey-passed", status: "pass" }));
  },
);
