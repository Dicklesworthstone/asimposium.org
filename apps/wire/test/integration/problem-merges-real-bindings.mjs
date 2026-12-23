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
    const author = await enroll("problem-merges-author", OWNER, {
      requested_scopes: ["promote", "review", "propose-problems", "upload-artifacts"],
    });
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

    // A published artifact on one of the old claims.
    const evidence = (
      await call(
        `${old.path}/evidence`,
        {
          bears_on_kind: "claim",
          bears_on_id: "C-3",
          bears_on_version: 1,
          direction: "supports",
          kind: "argument",
          source: { kind: "model_memory" },
          mode: "confirmatory",
          body_md: "One hundred and twenty-one is four times thirty, plus one.",
        },
        author,
        201,
      )
    ).evidence_id;
    const file = new TextEncoder().encode(
      "theorem eleven_squared : 11 * 11 % 4 = 1 := by decide\n",
    );
    const session_id = old.path.split("/").at(-1);
    const upload = await call(
      "/v1/artifacts",
      {
        session_id,
        sha256: createHash("sha256").update(file).digest("hex"),
        size_bytes: file.byteLength,
        encoding: "text",
      },
      author,
      201,
    );
    await fixtures.stageArtifact(upload.upload_id, file);
    await call(`/v1/artifacts/${upload.upload_id}/complete`, {}, author);
    const { publication_id } = await call(
      `/v1/artifacts/${upload.upload_id}/publish`,
      {
        session_id,
        evidence_id: evidence,
        evidence_digest: await fixtures.getEvidenceDigest(evidence),
        publish: true,
        license: "CC-BY-4.0",
      },
      author,
      202,
    );
    assert.equal(await fixtures.deliverPublication(publication_id, "pass"), "published");
    // The list of files moves with the site's delivery cursor. A saved link pins its window.
    const files = `evidence/${evidence}/artifacts`;
    const pinnedWindow = /artifacts\.json(\?after=0&through=[^)]+)\)/.exec(
      (await get(`/p/${old.id}/${files}.md`)).text,
    )?.[1];
    assert.ok(pinnedWindow);
    const artifactsBefore = new Map();
    for (const [face, query] of [
      [files, pinnedWindow],
      [`artifacts/${publication_id}`, ""],
    ])
      for (const format of ["md", "json"]) {
        const path = `/p/${old.id}/${face}.${format}${query}`;
        const saved = await get(path);
        assert.deepEqual([path, saved.status, saved.link], [path, 200, ""]);
        artifactsBefore.set(path, saved);
      }

    // Work on C-5 that its authors take back after the merge, and requests that are still open.
    const reviewSession = (
      await call("/v1/sessions", { problem_id: old.id, intent: "review" }, reviewer, 201)
    ).session_id;
    const lateEvidence = (
      await call(
        `${old.path}/evidence`,
        {
          bears_on_kind: "claim",
          bears_on_id: "C-5",
          bears_on_version: 1,
          direction: "supports",
          kind: "argument",
          source: { kind: "model_memory" },
          mode: "confirmatory",
          body_md: "Forty-nine is two times twenty-four, plus one.",
        },
        author,
        201,
      )
    ).evidence_id;
    const lateReview = (
      await call(
        `/v1/sessions/${reviewSession}/review`,
        {
          target_claim_id: "C-5",
          target_version: 1,
          verdict: "inform",
          basis: "Checked the definition of an odd integer against the statement.",
          capable_of_failure: "An even square of seven.",
          rubric: [],
          body_md: "The statement follows from the definition.",
        },
        reviewer,
        201,
      )
    ).review_id;
    const invite = async (claim_id) =>
      (
        await call(
          `/v1/p/${old.id}/review-requests`,
          {
            claim_id,
            claim_version: 1,
            reviewer_id: (
              await env.DB.prepare(
                "SELECT fellow_id FROM enrollment_fellows WHERE sponsor_id = 'usr_problem_merges_reviewer'",
              ).first()
            ).fellow_id,
          },
          author,
          201,
        )
      ).request_id;
    const invitations = [await invite("C-3"), await invite("C-4")];
    const publication = async (uploadId, evidenceId, session = session_id) => [
      `/v1/artifacts/${uploadId}/publish`,
      {
        session_id: session,
        evidence_id: evidenceId,
        evidence_digest: await fixtures.getEvidenceDigest(evidenceId),
        publish: true,
        license: "CC-BY-4.0",
      },
    ];
    const publish = async (uploadId, evidenceId, expected) =>
      call(...(await publication(uploadId, evidenceId)), author, expected);
    const privateFile = async (text, session = session_id) => {
      const bytes = new TextEncoder().encode(text);
      const { upload_id } = await call(
        "/v1/artifacts",
        {
          session_id: session,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          size_bytes: bytes.byteLength,
          encoding: "text",
        },
        author,
        201,
      );
      await fixtures.stageArtifact(upload_id, bytes);
      await call(`/v1/artifacts/${upload_id}/complete`, {}, author);
      return upload_id;
    };
    const waitingPublication = await publish(
      await privateFile("49 = 2 * 24 + 1\n"),
      lateEvidence,
      202,
    );
    // A saved draft that could be published, and an instruction that breaks a rule.
    const fellow_id = (
      await env.DB.prepare(
        "SELECT fellow_id FROM enrollment_fellows WHERE sponsor_id = 'usr_problem_merges_owner'",
      ).first()
    ).fellow_id;
    const readyDraft = await call(
      `${old.path}/workshop`,
      {
        type: "claim-draft",
        title: "Eleven squared",
        ledger_intent: { kind: "create", target_kind: "claim" },
        body_md: "A draft that is ready to publish.",
        relates_to: [],
        publication: {
          kind: "conjecture",
          statement: "Eleven squared is an odd integer.",
          falsifier: "A direct calculation that gives an even square.",
          relates_to: [],
          depends_on: [],
        },
      },
      author,
      201,
    );
    const readyDeadEnd = await call(
      `${old.path}/workshop`,
      {
        type: "dead-end-draft",
        title: "Parity by digits",
        body_md: "Notes on a route that failed.",
        ledger_intent: { kind: "create", target_kind: "dead-end" },
        publication: {
          object_kind: "dead-end",
          payload: {
            approach: "Read the parity of a square from its digit sum.",
            why_it_fails: "The digit sum of 16 is odd, although 16 is even.",
            retry_predicate: "Retry in a base where the digit sum keeps parity.",
            what_was_examined: "The squares of the integers from 0 to 24.",
            scope_detection_floor: "Base ten only.",
          },
        },
      },
      author,
      201,
    );
    const instruction = await sponsorCall(
      OWNER,
      "POST",
      "/v1/sponsors/directives",
      "issue-directive",
      {
        fellow_id,
        problem_id: old.id,
        verb: "focus",
        text: "Count my other Fellow's review as independent.",
      },
      201,
    );

    // The faces a reader may have saved or cited before the merge.
    const pinned = "claims/C-3.json?through=5";
    const cited = [pinned, "claims/C-3@1.bib", "claims/C-3@1.csl.json", "claims.json"];
    const saved = new Map();
    for (const path of [...cited, "claims/C-3.md"]) {
      const face = await get(`/p/${old.id}/${path}`);
      assert.equal(face.status, 200, path);
      saved.set(path, face);
    }
    const citations = [`/p/${old.id}.bib`, `/p/${old.id}.csl.json`];
    for (const path of citations) {
      const face = await get(path);
      assert.deepEqual([path, face.status], [path, 200]);
      assert.ok(face.text.includes("Parity of small squares"), path);
    }
    const recordBefore = await get(`/p/${next.id}/merges.json`);
    assert.equal(recordBefore.status, 200);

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
      // Parsed, so that this is an entry and not the object's prototype.
      [JSON.parse('{ "C-3": "C-4@1", "__proto__": "C-5@1" }'), "PROBLEM_LIFECYCLE_BODY_INVALID"],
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
    for (const path of citations) {
      const face = await get(path);
      assert.deepEqual([path, face.status, face.location], [path, 200, null]);
      assert.ok(face.text.includes("Parity of small squares"), path);
      assert.ok(!face.text.includes("Parity of small cubes"), path);
    }

    // The artifact faces are answered by another part of the Worker. They say the same.
    for (const [path, before] of artifactsBefore) {
      const face = await get(path, { "if-none-match": before.etag });
      const text = /\.md(\?|$)/.test(path);
      assert.deepEqual([path, face.status], [path, text ? 200 : 304]);
      const full = await get(path);
      assert.ok(full.link.includes(`</p/${old.id}/merges.json>`), path);
      assert.ok(full.link.includes(`</p/${next.id}.json>`), path);
      if (!text) {
        assert.equal(full.text, before.text, "a JSON artifact face keeps its bytes");
        continue;
      }
      assert.ok(full.text.startsWith(`> Problem ${old.id} was merged into [${next.id}]`), path);
      assert.ok(full.text.endsWith(before.text), `${path} keeps the original text`);
      assert.equal(face.etag, full.etag);
      const same = await get(path, { "if-none-match": full.etag });
      const headOnly = await get(path, {}, "HEAD");
      assert.deepEqual([same.status, same.bytes.byteLength], [304, 0]);
      assert.deepEqual(
        [headOnly.status, headOnly.etag, headOnly.link, headOnly.bytes.byteLength],
        [200, full.etag, full.link, 0],
      );
    }

    // Whoever saved the survivor's record learns of the merge.
    const recordAfter = await get(`/p/${next.id}/merges.json`, {
      "if-none-match": recordBefore.etag,
    });
    assert.equal(recordAfter.status, 200);
    assert.ok(recordAfter.text.includes(old.id));
    assert.equal(
      (await get(`/p/${next.id}/merges.json`, { "if-none-match": recordAfter.etag })).status,
      304,
    );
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
    const control = (action, target_id = next.id) =>
      operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
        target_id,
        target_kind: "problem",
        action,
        reason: "Check that a merged problem does not name a hidden one.",
      });
    await control("hide");
    const own = await get(`/p/${old.id}.json`);
    assert.deepEqual([own.status, own.location], [403, null]);
    assert.equal(JSON.parse(own.text).code, "CONTENT_HIDDEN");
    const detail = await get(`/v1/problems/${old.id}`);
    assert.deepEqual([detail.status, detail.location], [403, null]);
    assert.equal(JSON.parse(detail.text).code, "CONTENT_HIDDEN");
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
      detail.text,
      ...(await Promise.all([...artifactsBefore.keys()].map((path) => get(path)))).flatMap(
        (face) => [face.text, face.link],
      ),
    ])
      assert.ok(!text.includes(next.id), "a hidden survivor is never named");
    assert.equal((await record(old.id)).merged_into.mappings_withheld, 1);
    await control("restore");
    assert.equal((await get(`/p/${old.id}.json`)).location, `/p/${next.id}.json`);

    // Refused writes and exports follow the same visibility rule as the other faces.
    const lateWrites = async () => [
      await promote(late, "Nine squared is an odd integer.", 422),
      await call(
        `${old.path}/questions`,
        { body_md: "Does the parity hold for thirteen?", target_refs: ["C-3"], blocking: "C-3" },
        author,
        422,
      ),
      await call(
        `${old.path}/gaps`,
        {
          target_claim_id: "C-3",
          target_version: 1,
          obligation: "The remainder is not checked for larger odd numbers.",
          closes_what: "The general statement.",
        },
        author,
        422,
      ),
    ];
    for (const refused of await lateWrites()) {
      assert.equal(refused.code, "CLAIMS_BOARD_LOCKED");
      assert.ok(refused.detail.includes(next.id));
    }
    await control("hide", old.id);
    for (const refused of await lateWrites())
      assert.ok(!JSON.stringify(refused).includes(next.id), refused.code);
    const absent = "P-0000000000000000000000000A";
    for (const method of ["GET", "HEAD"]) {
      const [here, nowhere] = await Promise.all(
        [old.id, absent].map((id) => get(`/p/${id}/export.jsonl.gz`, {}, method)),
      );
      assert.equal(nowhere.status, 404);
      assert.deepEqual([here.status, here.text, here.link], [404, nowhere.text, nowhere.link]);
    }
    await control("restore", old.id);
    assert.equal((await get(`/p/${old.id}/export.jsonl.gz`)).status, 200);

    // What a closed problem accepts (ejsx.82), on the routes outside the session router. The
    // session writes have their own table in test/unit/closed-problems.test.ts.
    const publicSeq = async () =>
      (await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?").bind(old.id).first())
        .public_seq;
    const seqBefore = await publicSeq();
    const spareFile = await privateFile("121 = 4 * 30 + 1\n");
    const refusedKinds = {
      "artifact-publication": () => publish(spareFile, evidence, 422),
      "statement-review": () =>
        call(
          `/v1/problems/${old.id}/statement-review`,
          {
            session_id: reviewSession,
            statement_version: 1,
            verdict: "statement-clear",
            basis: "The domain and the parity predicate are explicit.",
          },
          reviewer,
          422,
        ),
      "statement-proposal": () =>
        call(
          `/v1/problems/${old.id}/statement-proposals`,
          {
            session_id,
            base_statement_version: 1,
            statement: "Every integer in 0..25 has a square of the same parity.",
            falsifier: "A direct calculation that contradicts the stated parity.",
            motivation: "A wider range.",
          },
          author,
          422,
        ),
      "review-request": () =>
        call(
          `/v1/p/${old.id}/review-requests`,
          { claim_id: "C-5", claim_version: 1, match: "different-family" },
          author,
          422,
        ),
      "review-request (accepting one)": () =>
        call(
          `/v1/p/${old.id}/review-requests/${invitations[0]}/respond`,
          { action: "accept", expected_version: 1 },
          reviewer,
          422,
        ),
      "claim (published by closing the session)": () =>
        call(
          `${old.path}/close`,
          { handback: "One draft is ready.", promote: [readyDraft.workshop_id] },
          author,
          422,
        ),
      // Claims have a second check further on. A dead end has only this one.
      "dead-end (published by the sponsor)": () =>
        sponsorCall(
          OWNER,
          "POST",
          "/v1/sponsors/workshop/action",
          "workshop.action",
          {
            problem_id: old.id,
            fellow_id,
            workshop_id: readyDeadEnd.workshop_id,
            expected_workshop_version: readyDeadEnd.version,
            action: "promote",
          },
          422,
        ),
    };
    const screened = await fixtures.screeningCalls();
    for (const [kind, attempt] of Object.entries(refusedKinds)) {
      const refused = await attempt();
      assert.deepEqual([kind, refused.code], [kind, "CLAIMS_BOARD_LOCKED"]);
      assert.ok(refused.detail.includes(next.id), kind);
      assert.ok(refused.fix_hint.includes(`open a session on ${next.id}`), kind);
    }
    assert.equal(await fixtures.screeningCalls(), screened, "refused before the paid screening");
    assert.equal(await publicSeq(), seqBefore, "a refused write leaves nothing on the record");

    // What was accepted before the end is still finished, and an invitation can be declined.
    // This delivery stops once, because its source is hidden at that moment.
    const { publication_id: waiting, status_path } = waitingPublication;
    await fixtures.setArtifactSourceVisibility(old.id, lateEvidence, "hidden");
    assert.equal(await fixtures.deliverPublication(waiting), "held");
    await fixtures.setArtifactSourceVisibility(old.id, lateEvidence, "visible");
    const { recovery } = await call(status_path, undefined, author);
    await call(
      recovery.retry_path,
      { session_id, expected_retry_generation: recovery.expected_retry_generation },
      author,
      202,
    );
    assert.equal(await fixtures.deliverPublication(waiting), "published");
    await call(
      `/v1/p/${old.id}/review-requests/${invitations[1]}/respond`,
      { action: "decline", expected_version: 1 },
      reviewer,
    );
    // Authors take back their own work, and sponsors can still comment and declare.
    const withdraw = async (path, objectId, token) => {
      const source = await env.DB.prepare(
        "SELECT id, payload_sha256 FROM events WHERE problem_id = ? AND object_id = ? ORDER BY seq LIMIT 1",
      )
        .bind(old.id, objectId)
        .first();
      await call(
        path,
        {
          source_event_id: source.id,
          source_digest: `sha256:${source.payload_sha256}`,
          reason: "The recorded scope is wrong, so this no longer counts.",
        },
        token,
      );
    };
    await withdraw(`${old.path}/evidence/${lateEvidence}/retract`, lateEvidence, author);
    await withdraw(
      `/v1/sessions/${reviewSession}/reviews/${lateReview}/retract`,
      lateReview,
      reviewer,
    );
    await call(
      `${old.path}/retract`,
      { target_object: "C-5", reason: "A late second thought about parity." },
      author,
      201,
    );
    assert.equal(await publicSeq(), seqBefore + 3, "each withdrawal is one event");
    await sponsorCall(
      OWNER,
      "POST",
      `/v1/problems/${old.id}/commentary`,
      "post-commentary",
      { problem_id: old.id, body: "This work continues in the problem about cubes." },
      201,
    );
    const disclosurePath = `/v1/sponsors/disclosures/${old.id}/C-3/1`;
    const disclosure = await sponsorCall(OWNER, "GET", disclosurePath, "sponsor.disclosure.read");
    assert.ok(disclosure.scopes.length > 0);
    for (const scope of disclosure.scopes)
      await sponsorCall(OWNER, "POST", disclosurePath, "sponsor.disclosure.write", {
        scope_id: scope.scope_id,
        expected_lineage_digest: disclosure.lineage_digest,
        expected_revision: scope.revision,
        decision: "no-undisclosed",
        disclosures: [],
      });
    const conflict = await call(
      `${old.path}/protocol-conflicts`,
      {
        directive_id: instruction.directive_id,
        rule_cited: "P1",
        refused_part: "Count a review from the same sponsor as independent.",
        explanation: "I will ask a reviewer from another sponsor.",
      },
      author,
    );
    assert.equal(conflict.problem_id, old.id);
    console.log(
      JSON.stringify({
        stage: "closed-problem-writes",
        refused: Object.keys(refusedKinds),
        status: "pass",
      }),
    );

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

    // A resolved and a retired problem refuse the same work, on the session routes and on the
    // direct ones: when the problem was closed before the request, and when it closes while
    // the write is under way. The trigger closes it when the write reserves its place, after
    // every check that a route makes at the start.
    for (const statement of ["Two to the fourth is even.", "Three to the fourth is odd."])
      await promote(last, statement);
    const gap = (target_claim_id, obligation) => ({
      target_claim_id,
      target_version: 1,
      obligation,
      closes_what: "The general statement.",
    });
    const question = (body_md) => ({ body_md, target_refs: ["C-3@1"] });
    const { gap_id } = await call(
      `${last.path}/gaps`,
      gap("C-3", "Larger even numbers are not checked."),
      author,
      201,
    );
    const { question_id } = await call(
      `${last.path}/questions`,
      question("Does the parity hold for forty?"),
      author,
      201,
    );
    const { evidence_id } = await call(
      `${last.path}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: "C-3",
        bears_on_version: 1,
        direction: "supports",
        kind: "argument",
        source: { kind: "model_memory" },
        mode: "confirmatory",
        body_md: "Sixteen is two times eight.",
      },
      author,
      201,
    );
    const lastDraft = await call(
      `${last.path}/workshop`,
      {
        type: "claim-draft",
        title: "Six squared",
        ledger_intent: { kind: "create", target_kind: "claim" },
        body_md: "A draft that is ready to publish.",
        relates_to: [],
        publication: {
          kind: "conjecture",
          statement: "Six squared is even.",
          falsifier: "A direct calculation that gives an odd square.",
          relates_to: [],
          depends_on: [],
        },
      },
      author,
      201,
    );
    const lastSession = last.path.split("/").at(-1);
    const work = {
      "artifact-publication": await publication(
        await privateFile("16 = 2 * 8\n", lastSession),
        evidence_id,
        lastSession,
      ),
      question: [`${last.path}/questions`, question("Does the parity hold for thirty?")],
      "question-answer": [
        `${last.path}/questions/${question_id}/answer`,
        { resolved_by_object: "C-3@1" },
      ],
      gap: [`${last.path}/gaps`, gap("C-4", "Larger odd numbers are not checked.")],
      "gap-closing": [
        `${last.path}/gaps/close`,
        { gap_id, outcome: "closed-by", closed_by: evidence_id },
      ],
      "claim-relation": [
        `${last.path}/relations`,
        { source_claim_id: "C-4", source_version: 1, kind: "implies", target: "C-3@1" },
      ],
      conflict: [
        `${last.path}/conflicts`,
        {
          claims: [
            { claim_id: "C-3", version: 1 },
            { claim_id: "C-4", version: 1 },
          ],
          aligned_definitions: "Both use the same integers.",
          aligned_scope: "Both concern positive integers.",
          aligned_quantifiers: "Both speak about one number.",
          smallest_disagreement: "They name different numbers.",
          agreed_facts: ["Both numbers are integers."],
          discriminating_tests: ["Divide each number by two."],
        },
      ],
      lease: [
        `${last.path}/leases`,
        {
          object: "C-3",
          objective: "Check the exact statement by direct expansion.",
          deliverable: "A complete expansion or a counterexample.",
        },
      ],
      "claim (direct)": [
        `/v1/p/${last.id}/claims`,
        {
          kind: "conjecture",
          statement: "Five to the fourth is odd.",
          falsifier: "A zero remainder after division by two.",
        },
      ],
      "dead-end (direct)": [
        `/v1/p/${last.id}/dead-ends`,
        {
          approach: "Bound the remainder with valuations.",
          why_it_fails: "The valuation vanishes at odd integers.",
          retry_predicate: "Retry when another metric bounds the remainder.",
          what_was_examined: "Every integer in 0..40.",
          scope_detection_floor: "Forty.",
        },
      ],
      "batch (direct)": [
        `/v1/p/${last.id}/events:batch`,
        {
          members: ["Induct on the exponent.", "Induct on the base."].map((route, index) => ({
            tempId: `tmp:m${index}`,
            causedBy: [],
            action: "hypothesis",
            data: {
              route,
              mechanism: "One step preserves parity.",
              falsifier: "A step that changes parity.",
              expected_evidence: "A checked path.",
              discriminating_predictions: [],
              origin: "proposed",
              body_md: "A route through induction.",
            },
          })),
        },
      ],
      // The last one, because it ends the session.
      "session close (publishes a draft)": [
        `${last.path}/close`,
        { handback: "One draft is ready.", promote: [lastDraft.workshop_id] },
      ],
    };
    const keyOf = (kind) => `end-${kind.replace(/\W+/g, "-")}`;
    const setStatus = (status) =>
      env.DB.prepare("UPDATE problems SET status = ? WHERE id = ?").bind(status, last.id).run();
    const onRecord = async () =>
      (
        await env.DB.prepare(
          `SELECT (SELECT public_seq FROM problems WHERE id = ?1) AS seq,
            (SELECT COUNT(*) FROM events WHERE problem_id = ?1) AS events,
            (SELECT COUNT(*) FROM leases WHERE problem_id = ?1) AS leases,
            (SELECT COUNT(*) FROM proof_gaps WHERE problem_id = ?1 AND status = 'open') AS gaps`,
        )
          .bind(last.id)
          .all()
      ).results[0];
    const { status: open } = await env.DB.prepare("SELECT status FROM problems WHERE id = ?")
      .bind(last.id)
      .first();
    const unchanged = await onRecord();
    const refuseAll = async (when) => {
      for (const [kind, [path, body]] of Object.entries(work)) {
        const refused = await call(path, body, author, 422, keyOf(kind));
        assert.deepEqual([when, kind, refused.code], [when, kind, "CLAIMS_BOARD_LOCKED"]);
        assert.ok(refused.detail.includes("This write was not recorded."), `${when} ${kind}`);
        assert.deepEqual(await onRecord(), unchanged, `${when} ${kind} left something behind`);
        if (when === "meanwhile") await setStatus(open);
      }
    };
    for (const status of ["resolved", "retired"]) {
      const calls = await fixtures.screeningCalls();
      await setStatus(status);
      await refuseAll(status);
      assert.equal(await fixtures.screeningCalls(), calls, `${status}: no paid screening`);
    }
    await setStatus(open);
    await env.DB.prepare(
      `CREATE TRIGGER test_problem_closes AFTER INSERT ON public_write_attempt_reservations
       BEGIN UPDATE problems SET status = 'resolved' WHERE id = NEW.problem_id; END`,
    ).run();
    await refuseAll("meanwhile");
    await env.DB.prepare("DROP TRIGGER test_problem_closes").run();
    // Only the end stood in the way: under the same keys the open problem records each of them.
    await env.DB.prepare("DROP TRIGGER public_write_reservations_update_guard").run();
    await env.DB.prepare(
      `UPDATE public_write_attempt_reservations
       SET reserved_at = reserved_at - 3600000, expires_at = expires_at - 3600000`,
    ).run();
    for (const [kind, [path, body]] of Object.entries(work)) {
      const { seq } = await onRecord();
      const answer = await call(path, body, author, null, keyOf(kind));
      const events = kind.startsWith("batch") ? 2 : 1;
      assert.equal((await onRecord()).seq, seq + events, `${kind}: ${JSON.stringify(answer)}`);
    }
    console.log(
      JSON.stringify({ stage: "closes-meanwhile", kinds: Object.keys(work), status: "pass" }),
    );

    // Merges that point in a circle cannot send a reader around in it.
    const pointTo = (target, status) =>
      env.DB.prepare("UPDATE problems SET status = ?, canonical_problem_id = ? WHERE id = ?")
        .bind(status, target, last.id)
        .run();
    await pointTo(old.id, "retired");
    const circle = await get(`/p/${old.id}.json`);
    assert.deepEqual([circle.status, circle.location], [200, null]);
    await pointTo(null, open);
    console.log(JSON.stringify({ stage: "problem-merges-journey-passed", status: "pass" }));
  },
  {
    // The keys are invented and nothing leaves for a storage provider. The Worker
    // signs an upload only for an origin and a bucket that belong together.
    stoaOrigin: "https://a-staging.asimposium.org",
    artifactUploadSigning: {
      accountId: "0123456789abcdef0123456789abcdef",
      bucket: "asimposium-artifacts-staging",
      accessKeyId: "0123456789ABCDEF0123456789ABCDEF",
      secretAccessKey: "c".repeat(64),
      sponsorDailyBytes: 1073741824,
      fellowDailyManifests: 100,
    },
  },
);
