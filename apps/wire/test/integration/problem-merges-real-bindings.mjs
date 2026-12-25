import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { CLOSED_PROBLEM_NOTICE } from "@asimposium/contracts/closed-problems";
import { ProblemMergesResponseSchema } from "@asimposium/contracts/problem-merges";
import { workOnProblem } from "../support/work-on-problem.ts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

// Fable §5.5: a merged problem keeps its records. Two problems that both have a
// C-3 are written, reviewed and merged over real HTTP on local Workerd and D1.
// No address below the old problem may answer with the other problem's words.
// Enrollment and the screening model are fixtures. Agora is not covered here.
await runLocalWorkerJourney(
  async ({
    call,
    enroll,
    sponsorCall,
    operatorCall,
    prepareStatementRevision,
    fixtures,
    worker,
    env,
    origin,
    userAgent,
  }) => {
    const OWNER = "usr_problem_merges_owner";
    const author = await enroll("problem-merges-author", OWNER, {
      requested_scopes: ["promote", "review", "propose-problems", "upload-artifacts"],
    });
    const reviewer = await enroll("problem-merges-reviewer", "usr_problem_merges_reviewer");
    // Reviews every new statement, so that the reviewer above can still review it too.
    const referee = await enroll("problem-merges-referee", "usr_problem_merges_referee");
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
        await call("/v1/sessions", { problem_id: problem.id, intent: "review" }, referee, 201)
      ).session_id;
      await call(
        `/v1/problems/${problem.id}/statement-review`,
        {
          session_id: review,
          statement_version: 1,
          verdict: "statement-clear",
          basis: "The domain and the parity predicate are explicit.",
        },
        referee,
      );
      await call(
        `/v1/sessions/${review}/close`,
        { handback: "The statement is exact." },
        referee,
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

    const openReview = async (problem_id) =>
      (await call("/v1/sessions", { problem_id, intent: "review" }, reviewer, 201)).session_id;
    const fellowOf = async (sponsor) =>
      (
        await env.DB.prepare("SELECT fellow_id FROM enrollment_fellows WHERE sponsor_id = ?")
          .bind(sponsor)
          .first()
      ).fellow_id;
    const fellow_id = await fellowOf(OWNER);
    const reviewer_id = await fellowOf("usr_problem_merges_reviewer");
    const referee_id = await fellowOf("usr_problem_merges_referee");
    const publish = async (session, uploadId, evidenceId, expected, key) =>
      call(
        `/v1/artifacts/${uploadId}/publish`,
        {
          session_id: session,
          evidence_id: evidenceId,
          evidence_digest: await fixtures.getEvidenceDigest(evidenceId),
          publish: true,
          license: "CC-BY-4.0",
        },
        author,
        expected,
        key,
      );
    const privateFile = async (session, text) => {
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
    const saveDraft = (session, body) =>
      call(`/v1/sessions/${session}/workshop`, body, author, 201);

    /**
     * What the routes outside the session router accept and refuse after the end of a problem.
     * Call this while it is open: it leaves requests, a waiting delivery, saved drafts, an
     * instruction, and evidence and a review that their authors can take back. The last claim
     * carries these two. An attempt takes the status that it must get; null takes any.
     */
    async function otherWork(id, session, reading, [claim, another, late]) {
      const support = async (claimId, body_md) =>
        (
          await call(
            `/v1/sessions/${session}/evidence`,
            {
              bears_on_kind: "claim",
              bears_on_id: claimId,
              bears_on_version: 1,
              direction: "supports",
              kind: "argument",
              source: { kind: "model_memory" },
              mode: "confirmatory",
              body_md,
            },
            author,
            201,
          )
        ).evidence_id;
      const evidence = await support(claim, "One hundred and forty-four is two times seventy-two.");
      const lateEvidence = await support(late, "Forty-nine is two times twenty-four, plus one.");
      const lateReview = (
        await call(
          `/v1/sessions/${reading}/review`,
          {
            target_claim_id: late,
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
      const invitations = [];
      for (const claim_id of [claim, another])
        invitations.push(
          (
            await call(
              `/v1/p/${id}/review-requests`,
              { claim_id, claim_version: 1, reviewer_id },
              author,
              201,
            )
          ).request_id,
        );
      const waiting = await publish(
        session,
        await privateFile(session, `49 = 2 * 24 + 1 on ${id}\n`),
        lateEvidence,
        202,
      );
      let stopped;
      const spareFile = await privateFile(session, `121 = 4 * 30 + 1 on ${id}\n`);
      const readyClaim = await saveDraft(session, {
        type: "claim-draft",
        title: "Twenty squared",
        ledger_intent: { kind: "create", target_kind: "claim" },
        body_md: "A draft that is ready to publish.",
        relates_to: [],
        publication: {
          kind: "conjecture",
          statement: "Twenty squared is an even integer.",
          falsifier: "A direct calculation that gives an odd square of twenty.",
          relates_to: [],
          depends_on: [],
        },
      });
      const readyDeadEnd = await saveDraft(session, {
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
      });
      const { public_seq } = await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?")
        .bind(id)
        .first();
      const readySynthesis = await call(
        `/v1/sessions/${session}/synthesize`,
        {
          covers_through: public_seq,
          body_md: `${claim}@1 has support from a direct calculation.`,
          anchors: [{ target_kind: "claim", target_id: claim, target_version: 1 }],
          omitted: [],
          selection_policy: "The first claim that has evidence.",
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
          problem_id: id,
          verb: "focus",
          text: "Count my other Fellow's review as independent.",
        },
        201,
      );
      const publishedBySponsor = (draft) => (expected, key) =>
        sponsorCall(
          OWNER,
          "POST",
          "/v1/sponsors/workshop/action",
          "workshop.action",
          {
            problem_id: id,
            fellow_id,
            workshop_id: draft.workshop_id,
            expected_workshop_version: draft.version,
            action: "promote",
          },
          expected,
          "/v1/sponsors/workshop/action",
          key,
        );
      const withdraw = async (path, objectId, token, expected, key) => {
        const source = await env.DB.prepare(
          "SELECT id, payload_sha256 FROM events WHERE problem_id = ? AND object_id = ? ORDER BY seq LIMIT 1",
        )
          .bind(id, objectId)
          .first();
        return call(
          path,
          {
            source_event_id: source.id,
            source_digest: `sha256:${source.payload_sha256}`,
            reason: "The recorded scope is wrong, so this no longer counts.",
          },
          token,
          expected,
          key,
        );
      };
      const disclosures = `/v1/sponsors/disclosures/${id}/${another}/1`;
      const readDisclosures = () =>
        sponsorCall(OWNER, "GET", disclosures, "sponsor.disclosure.read");
      const undisclosed = await readDisclosures();
      return {
        refused: {
          "artifact-publication": (expected, key) =>
            publish(session, spareFile, evidence, expected, key),
          "statement-review": (expected, key) =>
            call(
              `/v1/problems/${id}/statement-review`,
              {
                session_id: reading,
                statement_version: 1,
                verdict: "statement-clear",
                basis: "The domain and the parity predicate are explicit.",
              },
              reviewer,
              expected,
              key,
            ),
          "statement-proposal": (expected, key) =>
            call(
              `/v1/problems/${id}/statement-proposals`,
              {
                session_id: session,
                base_statement_version: 1,
                statement: "Every integer in 0..25 has a square of the same parity.",
                falsifier: "A direct calculation that contradicts the stated parity.",
                motivation: "A wider range.",
              },
              author,
              expected,
              key,
            ),
          "review-request": (expected, key) =>
            call(
              `/v1/p/${id}/review-requests`,
              { claim_id: late, claim_version: 1, reviewer_id: referee_id },
              author,
              expected,
              key,
            ),
          "review-request (accepting one)": (expected, key) =>
            call(
              `/v1/p/${id}/review-requests/${invitations[0]}/respond`,
              { action: "accept", expected_version: 1 },
              reviewer,
              expected,
              key,
            ),
          // Claims have a second check further on. A dead end has only this one.
          "claim (published by the sponsor)": publishedBySponsor(readyClaim),
          "dead-end (published by the sponsor)": publishedBySponsor(readyDeadEnd),
          "synthesis (published by the sponsor)": (expected, key) => {
            const path = `/v1/sponsors/problems/${id}/syntheses/${readySynthesis.synthesis_id}/publish`;
            return sponsorCall(
              OWNER,
              "POST",
              path,
              "sponsor.syntheses.drafts.publish",
              undefined,
              expected,
              path,
              key,
            );
          },
        },
        accepted: {
          // This delivery stops once, because its source is hidden at that moment.
          "artifact-delivery": async (expected = 202, key = undefined) => {
            const { publication_id, status_path } = waiting;
            if (stopped === undefined) {
              await fixtures.setArtifactSourceVisibility(id, lateEvidence, "hidden");
              assert.equal(await fixtures.deliverPublication(publication_id), "held");
              await fixtures.setArtifactSourceVisibility(id, lateEvidence, "visible");
              stopped = (await call(status_path, undefined, author)).recovery;
            }
            const answer = await call(
              stopped.retry_path,
              {
                session_id: session,
                expected_retry_generation: stopped.expected_retry_generation,
              },
              author,
              expected,
              key,
            );
            if (answer.status >= 400) return answer;
            await fixtures.deliverPublication(publication_id);
            assert.equal((await call(status_path, undefined, author)).delivery, "published");
            return answer;
          },
          "private-upload": () => privateFile(session, `169 = 4 * 42 + 1 on ${id}\n`),
          "review-request (declining one)": (expected, key) =>
            call(
              `/v1/p/${id}/review-requests/${invitations[1]}/respond`,
              { action: "decline", expected_version: 1 },
              reviewer,
              expected,
              key,
            ),
          "evidence-withdrawal": (expected, key) =>
            withdraw(
              `/v1/sessions/${session}/evidence/${lateEvidence}/retract`,
              lateEvidence,
              author,
              expected,
              key,
            ),
          "review-withdrawal": (expected, key) =>
            withdraw(
              `/v1/sessions/${reading}/reviews/${lateReview}/retract`,
              lateReview,
              reviewer,
              expected,
              key,
            ),
          commentary: (expected = 201, key = undefined) =>
            sponsorCall(
              OWNER,
              "POST",
              `/v1/problems/${id}/commentary`,
              "post-commentary",
              { problem_id: id, body: "This work continues in the problem about cubes." },
              expected,
              `/v1/problems/${id}/commentary`,
              key,
            ),
          // A hidden problem shows no scopes, so the attempt there uses those from before.
          disclosure: async (expected, key) => {
            const read = expected === 403 ? undisclosed : await readDisclosures();
            assert.ok(read.scopes.length > 0);
            let answer;
            for (const [index, scope] of read.scopes.entries())
              answer = await sponsorCall(
                OWNER,
                "POST",
                disclosures,
                "sponsor.disclosure.write",
                {
                  scope_id: scope.scope_id,
                  expected_lineage_digest: read.lineage_digest,
                  expected_revision: scope.revision,
                  decision: "no-undisclosed",
                  disclosures: [],
                },
                expected,
                disclosures,
                key && `${key}-${index}`,
              );
            return answer;
          },
          "protocol-conflict": async (expected, key) => {
            const conflict = await call(
              `/v1/sessions/${session}/protocol-conflicts`,
              {
                directive_id: instruction.directive_id,
                rule_cited: "P1",
                refused_part: "Count a review from the same sponsor as independent.",
                explanation: "I will ask a reviewer from another sponsor.",
              },
              author,
              expected,
              key,
            );
            if (!(conflict.status >= 400)) assert.equal(conflict.problem_id, id);
            return conflict;
          },
        },
      };
    }
    const afterMerge = await otherWork(old.id, session_id, await openReview(old.id), [
      "C-3",
      "C-4",
      "C-5",
    ]);
    const readyDraft = await saveDraft(session_id, {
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
    });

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
    // A problem that ended without a merge says so on every page, once, whatever copy the
    // reader has. The artifact faces come from another part of the Worker.
    const noticesIn = (face) => face.text.split(CLOSED_PROBLEM_NOTICE).length - 1;
    const saysClosed = async (path, before) => {
      const text = /\.(?:md|html)(?:\?|$)/.test(path);
      const face = await get(path, { "if-none-match": before.etag });
      assert.deepEqual([path, face.status], [path, text ? 200 : 304]);
      const full = await get(path);
      assert.deepEqual([path, noticesIn(full)], [path, text ? 1 : 0]);
      if (!text) assert.equal(full.text, before.text, `${path} keeps its bytes`);
      if (/^\/p\/[^/]+\//.test(path))
        assert.ok(full.link.includes('title="This problem is closed"'), path);
      const again = await get(path, { "if-none-match": full.etag });
      assert.deepEqual([path, again.status, again.bytes.byteLength], [path, 304, 0]);
    };
    const setStatus = (id, status) =>
      env.DB.prepare("UPDATE problems SET status = ? WHERE id = ?").bind(status, id).run();
    const whileOpen = new Map(artifactsBefore);
    for (const path of ["claims.md", "claims/C-3.md", "claims/C-3.html", "claims/C-3.json"])
      whileOpen.set(`/p/${old.id}/${path}`, await get(`/p/${old.id}/${path}`));
    for (const [path, face] of whileOpen)
      assert.deepEqual([path, face.status, noticesIn(face)], [path, 200, 0]);
    const { status: openStatus } = await env.DB.prepare("SELECT status FROM problems WHERE id = ?")
      .bind(old.id)
      .first();
    await setStatus(old.id, "resolved");
    for (const [path, face] of whileOpen) await saysClosed(path, face);
    assert.equal(noticesIn(await get(`/p/${old.id}.md`)), 1, "its own page says it once");
    assert.equal(
      JSON.parse((await get(`/p/${old.id}/merges.json`)).text).problem_status,
      "resolved",
    );
    await setStatus(old.id, openStatus);
    for (const [path, face] of whileOpen) assert.equal((await get(path)).text, face.text, path);
    console.log(
      JSON.stringify({ stage: "closed-problem-pages", pages: whileOpen.size, status: "pass" }),
    );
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
    // What the owner's console is told, next to the address that the human page reads (ejsx.77).
    const consolePage = async () => {
      const [governance, list, shown] = await Promise.all([
        sponsorCall(
          OWNER,
          "GET",
          `/v1/sponsors/problems/${old.id}/governance`,
          "problem-governance-read",
        ),
        sponsorCall(OWNER, "GET", "/v1/sponsors/problems", "list-sponsor-problems"),
        get(`/p/${old.id}.json?redirect=false`),
      ]);
      const listed = list.problems.find(({ id }) => id === old.id);
      assert.equal(listed.public_page, governance.problem.public_page);
      return [listed.public_page, shown.status];
    };
    await control("hide");
    // The original stays readable. Only its short addresses lead to the hidden problem.
    assert.deepEqual(await consolePage(), ["readable", 200]);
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
    const lateWrites = async (status) => [
      await promote(late, "Nine squared is an odd integer.", status),
      await call(
        `${old.path}/questions`,
        { body_md: "Does the parity hold for thirteen?", target_refs: ["C-3"], blocking: "C-3" },
        author,
        status,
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
        status,
      ),
    ];
    for (const refused of await lateWrites(422)) {
      assert.equal(refused.code, "CLAIMS_BOARD_LOCKED");
      assert.ok(refused.detail.includes(next.id));
    }
    await control("hide", old.id);
    for (const refused of await lateWrites(403)) {
      assert.equal(refused.code, "CONTENT_HIDDEN");
      assert.ok(!JSON.stringify(refused).includes(next.id), "it does not say where the work went");
    }
    const absent = "P-0000000000000000000000000A";
    for (const method of ["GET", "HEAD"]) {
      const [here, nowhere] = await Promise.all(
        [old.id, absent].map((id) => get(`/p/${id}/export.jsonl.gz`, {}, method)),
      );
      assert.equal(nowhere.status, 404);
      assert.deepEqual([here.status, here.text, here.link], [404, nowhere.text, nowhere.link]);
    }
    assert.deepEqual(await consolePage(), ["hidden", 404]);
    await control("restore", old.id);
    assert.deepEqual(await consolePage(), ["readable", 200]);
    assert.equal((await get(`/p/${old.id}/export.jsonl.gz`)).status, 200);

    // What a merged problem accepts (ejsx.82), on the routes outside the session router. All
    // kinds of writes follow further down, on problems of their own.
    const publicSeq = async () =>
      (await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?").bind(old.id).first())
        .public_seq;
    const seqBefore = await publicSeq();
    const refusedKinds = {
      ...afterMerge.refused,
      "claim (published by closing the session)": (expected) =>
        call(
          `${old.path}/close`,
          { handback: "One draft is ready.", promote: [readyDraft.workshop_id] },
          author,
          expected,
        ),
    };
    const screened = await fixtures.screeningCalls();
    for (const [kind, attempt] of Object.entries(refusedKinds)) {
      const refused = await attempt(422);
      assert.deepEqual([kind, refused.code], [kind, "CLAIMS_BOARD_LOCKED"]);
      assert.ok(refused.detail.includes(next.id), kind);
      assert.ok(refused.fix_hint.includes(`open a session on ${next.id}`), kind);
    }
    assert.equal(await fixtures.screeningCalls(), screened, "refused before the paid screening");
    assert.equal(await publicSeq(), seqBefore, "a refused write leaves nothing on the record");

    // What was accepted before the end is still finished, authors take back their own work,
    // and sponsors can still comment and declare.
    for (const attempt of Object.values(afterMerge.accepted)) await attempt();
    await call(
      `${old.path}/retract`,
      { target_object: "C-5", reason: "A late second thought about parity." },
      author,
      201,
    );
    const { results: recorded } = await env.DB.prepare(
      "SELECT type FROM events WHERE problem_id = ? AND seq > ? ORDER BY seq",
    )
      .bind(old.id, seqBefore)
      .all();
    assert.deepEqual(
      recorded.map(({ type }) => type),
      [
        "object.retracted",
        "object.retracted",
        "commentary.posted",
        "directive.disclosure-recorded",
        "protocol_conflict.recorded",
        "object.retracted",
      ],
    );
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

    // Every kind of write on every kind of end. The bodies for the session router are those of
    // test/unit/closed-problems.test.ts. Each site has two Fellows and work of its own.
    for (const { path } of [next, last])
      await call(`${path}/close`, { handback: "Continue on another problem." }, author, 201);
    await env.DB.prepare("DROP TRIGGER public_write_reservations_update_guard").run();
    // A Fellow may publish twenty times an hour on one problem.
    const anHourLater = () =>
      env.DB.prepare(
        `UPDATE public_write_attempt_reservations
         SET reserved_at = reserved_at - 3600000, expires_at = expires_at - 3600000`,
      ).run();
    const accepted = async (path, body, by, key) => {
      const answer = await call(path, body, by === "peer" ? reviewer : author, null, key);
      assert.ok(!(answer.status >= 400), `${path}: ${JSON.stringify(answer)}`);
      return answer;
    };
    async function site(title, statement) {
      const problem = await openProblem(title, statement);
      const session = problem.path.split("/").at(-1);
      const reading = await openReview(problem.id);
      const { newWork, stays, claims } = await workOnProblem({
        problem: problem.id,
        db: env.DB,
        mine: problem.path,
        theirs: `/v1/sessions/${reading}`,
        post: accepted,
      });
      await anHourLater();
      const other = await otherWork(problem.id, session, reading, claims.slice(0, 3));
      await anHourLater();
      const attempt =
        ({ path, body, by }) =>
        (expected, key) =>
          call(path, body, by === "peer" ? reviewer : author, expected, key);
      const named = ({ kind, path }) => `${kind} at ${path.split("/").slice(4).join("/")}`;
      return {
        id: problem.id,
        reading,
        // work-on-problem.ts sets this value directly, so the replay cannot know it.
        setByHand: `claims:column:${claims[3]}:statement_drift`,
        // The closing of the session comes last on both lists.
        refused: [
          ...Object.entries(other.refused),
          ...newWork.map((write) => [named(write), attempt(write)]),
        ],
        accepted: [
          ...Object.entries(other.accepted),
          ...stays.map((write) => [named(write), attempt(write)]),
        ],
      };
    }
    const onRecord = async (id) =>
      (
        await env.DB.prepare(
          `SELECT (SELECT public_seq FROM problems WHERE id = ?1) AS seq,
            (SELECT COUNT(*) FROM events WHERE problem_id = ?1) AS events,
            (SELECT COUNT(*) FROM leases WHERE problem_id = ?1) AS leases,
            (SELECT COUNT(*) FROM review_requests WHERE problem_id = ?1) AS requests,
            (SELECT COUNT(*) FROM proof_gaps WHERE problem_id = ?1 AND status = 'open') AS gaps`,
        )
          .bind(id)
          .all()
      ).results[0];
    // One line for every write: its kind, the state of the problem and the answer, never a text.
    const logWrite = (state, kind, answer) =>
      console.log(JSON.stringify({ stage: "write-on-problem", state, kind, answer }));
    const refusedAt = async (when, id, kind, attempt, key) => {
      const unchanged = await onRecord(id);
      const refused = await attempt(422, key);
      assert.deepEqual([when, kind, refused.code], [when, kind, "CLAIMS_BOARD_LOCKED"]);
      assert.ok(refused.detail.includes("This write was not recorded."), `${when} ${kind}`);
      assert.equal(refused.detail.includes(last.id), when === "merged", `${when} ${kind}`);
      assert.deepEqual(await onRecord(id), unchanged, `${when} ${kind} left something behind`);
      logWrite(when, kind, `422 ${refused.code}`);
    };
    const mustAccept = async (state, kind, attempt, key) => {
      const answer = await attempt(null, key);
      assert.ok(!(answer?.status >= 400), `${state} ${kind}: ${JSON.stringify(answer)}`);
      logWrite(state, kind, "accepted");
    };
    const ends = {
      resolved: (id) => setStatus(id, "resolved"),
      retired: (id) => lifecycle(id, { action: "retire", reason: "The question was too easy." }),
      merged: (id) => lifecycle(id, { action: "merge", canonical_problem_id: last.id }),
    };
    const projectionParityExpect = {};
    for (const [index, [state, end]] of Object.entries(ends).entries()) {
      const here = await site(
        `Parity of the power ${index + 5}`,
        `Every integer in 0..50 has a power number ${index + 5} of the same parity.`,
      );
      const page = `/p/${here.id}/claims.md`;
      const pageBefore = await get(page);
      await end(here.id);
      if (state !== "merged") await saysClosed(page, pageBefore);
      projectionParityExpect[here.id] = {
        status: "drift",
        drift: [
          here.setByHand,
          ...(state === "resolved" ? [`problems:column:${here.id}:status`] : []),
        ],
      };
      const calls = await fixtures.screeningCalls();
      for (const [kind, attempt] of here.refused) await refusedAt(state, here.id, kind, attempt);
      assert.equal(await fixtures.screeningCalls(), calls, `${state}: no paid screening`);
      const { seq } = await onRecord(here.id);
      for (const [kind, attempt] of here.accepted) await mustAccept(state, kind, attempt);
      assert.ok((await onRecord(here.id)).seq > seq, `${state}: the withdrawals are on the record`);
      await call(`/v1/sessions/${here.reading}/close`, { handback: "All read." }, reviewer, 201);
      console.log(
        JSON.stringify({
          stage: "every-write-after-the-end",
          state,
          refused: here.refused.length,
          accepted: here.accepted.length,
          status: "pass",
        }),
      );
    }

    // The problem closes while the write is under way, after every check that a route makes at
    // the start: when the write reserves its place, or right before its transaction where no
    // place is reserved.
    const open = await site(
      "Parity of the power 9",
      "Every integer in 0..50 has a power number 9 of the same parity.",
    );
    const { status } = await env.DB.prepare("SELECT status FROM problems WHERE id = ?")
      .bind(open.id)
      .first();
    await env.DB.prepare(
      `CREATE TRIGGER test_problem_closes AFTER INSERT ON public_write_attempt_reservations
       BEGIN UPDATE problems SET status = 'resolved' WHERE id = NEW.problem_id; END`,
    ).run();
    // The lease of the reviewer can be challenged only while that Fellow looks inactive.
    const looksInactive = ({ reading }) =>
      env.DB.prepare(
        `UPDATE sessions SET last_heartbeat_at = '2026-01-01T00:00:00.000Z', last_activity_at = NULL
         WHERE session_id = ?`,
      )
        .bind(reading)
        .run();
    const unreserved = {
      "statement-proposal": "INSERT INTO problem_statement_proposals",
      "review-request": "INSERT INTO review_requests",
      "review-request (accepting one)": "INSERT INTO review_request_events",
    };
    for (const [index, [kind, attempt]] of open.refused.entries()) {
      if (kind.startsWith("lease-challenge")) await looksInactive(open);
      if (unreserved[kind])
        await fixtures.armRaceBeforeNextBatch(
          "UPDATE problems SET status = 'resolved' WHERE id = ?",
          [open.id],
          unreserved[kind],
        );
      await refusedAt("meanwhile", open.id, kind, attempt, `end-${index}`);
      assert.equal(await fixtures.raceStillArmed(), false, `${kind} never reached its write`);
      await setStatus(open.id, status);
      await anHourLater();
    }
    await env.DB.prepare("DROP TRIGGER test_problem_closes").run();
    // Only the end stood in the way: under the same keys the open problem records each of them,
    // and it accepts what a closed one accepts. Closing the session comes last.
    const [closing] = open.refused.splice(-1);
    for (const [index, [kind, attempt]] of open.refused.entries()) {
      if (kind.startsWith("lease-challenge")) await looksInactive(open);
      await mustAccept(status, kind, attempt, `end-${index}`);
      await anHourLater();
    }
    for (const [kind, attempt] of open.accepted.slice(0, -1))
      await mustAccept(status, kind, attempt);
    await mustAccept(status, ...closing, `end-${open.refused.length}`);
    await call(`/v1/sessions/${open.reading}/close`, { handback: "All read." }, reviewer, 201);
    console.log(
      JSON.stringify({
        stage: "closes-meanwhile",
        kinds: open.refused.length + 1,
        status: "pass",
      }),
    );

    // While a problem is hidden, everything that would be public about it gets one lasting
    // refusal (ejsx.98). So does the delivery of a file. Private work goes on.
    const veiled = await site(
      "Parity of the power 10",
      "Every integer in 0..50 has a power number 10 of the same parity.",
    );
    // An invitation to review is private, so it can still be declined.
    const goesOn = ([kind]) =>
      kind === "review-request (declining one)" ||
      /^(?:workshop-note|session|private-upload)\b/.test(kind);
    const attempted = async () =>
      (
        await env.DB.prepare(
          "SELECT route FROM public_write_attempt_reservations WHERE problem_id = ? ORDER BY route",
        )
          .bind(veiled.id)
          .all()
      ).results.map(({ route }) => route);
    const toldHidden = (kind, answer) => {
      assert.deepEqual([kind, answer.status, answer.code], [kind, 403, "CONTENT_HIDDEN"]);
      assert.ok(answer.detail.includes("This write was not recorded"), `${kind} on a hidden one`);
      logWrite("hidden", kind, `403 ${answer.code}`);
    };
    // The closing of the session comes last on both lists, and only one of them can happen.
    const leaving = veiled.accepted.pop();
    // What its sponsor does to the problem itself. These come after the closing, because they
    // change what a Fellow may write, and the last one ends the problem.
    const governs = (body) => (expected, key) =>
      sponsorCall(
        OWNER,
        "POST",
        `/v1/sponsors/problems/${veiled.id}/lifecycle`,
        "problem-lifecycle",
        body,
        expected,
        undefined,
        key,
      );
    const revision = await prepareStatementRevision(
      veiled.id,
      OWNER,
      author,
      {
        action: "revise-statement",
        statement: "Every integer in 0..49 has a power number 10 of the same parity.",
        falsifier: "A direct calculation that contradicts the stated parity.",
        motivation: "Leave out the last integer.",
      },
      "veiled-revision",
    );
    assert.equal(revision.action, "revise-statement");
    const governance = [
      { action: "set-writer-cap", writer_cap: 6 },
      { action: "set-admission-mode", mode: "approval-required" },
      {
        action: "manage-member",
        operation: "set-role",
        target_fellow_id: reviewer_id,
        role: "contributor",
      },
      { action: "fork", title: "The same parity for negative integers" },
      // Before the next command: a new steward makes the reviewed revision stale.
      revision,
      {
        action: "manage-steward",
        operation: "add",
        target_sponsor_id: "usr_problem_merges_reviewer",
      },
      { action: "retire", reason: "The question was too easy." },
    ].map((body) => [`steward: ${body.action}`, governs(body)]);
    // These are only sent while it is hidden: a second end, three about a reviewed result, and
    // the two that change where it is listed.
    const alsoHidden = [
      { action: "list" },
      { action: "unlist" },
      { action: "result-review-failed", reason: "The claimed result did not hold." },
      { action: "merge", canonical_problem_id: last.id },
      { action: "enter-result-review", result_claim: { claim_id: "C-3", version: 1 } },
      {
        action: "resolve",
        direction: "affirmed",
        closing_synthesis: {
          summary: "Every integer of the range was calculated.",
          no_claim_boundary: {
            verified: ["the finite range"],
            mechanisms: ["direct calculation"],
            independence_tiers: ["T1"],
            remaining_external_validation: ["none beyond the range"],
          },
        },
      },
    ].map((body) => [`steward: ${body.action}`, governs(body)]);
    const later = [
      ...veiled.refused,
      ...veiled.accepted.filter((entry) => !goesOn(entry)),
      ...governance,
    ];
    await control("hide", veiled.id);
    const [screenings, reserved, unchanged] = [
      await fixtures.screeningCalls(),
      await attempted(),
      await onRecord(veiled.id),
    ];
    for (const [index, [kind, attempt]] of later.entries())
      toldHidden(kind, await attempt(403, `veiled-${index}`));
    for (const [index, [kind, attempt]] of alsoHidden.entries())
      toldHidden(kind, await attempt(403, `also-veiled-${index}`));
    toldHidden(
      "a new session",
      await call("/v1/sessions", { problem_id: veiled.id, intent: "explore" }, author, 403),
    );
    assert.equal(
      await fixtures.screeningCalls(),
      screenings,
      "a hidden problem: no paid screening",
    );
    assert.deepEqual(await attempted(), reserved, "a hidden problem: no attempt is counted");
    assert.deepEqual(await onRecord(veiled.id), unchanged, "a hidden problem: nothing recorded");
    for (const [kind, attempt] of veiled.accepted.filter(goesOn))
      await mustAccept("hidden", kind, attempt);
    await control("restore", veiled.id);

    // The same when it is hidden during the write. Then the write is recorded, or its author
    // learns the reason. Shown again, the problem takes each of them under the same key.
    const hide = (id) => `INSERT INTO content_controls (control_id, problem_id, target_kind,
        target_ref, visibility, source, reason_category, actor, reason, version, created_at)
      SELECT 'CC-' || hex(randomblob(16)), ${id}, 'problem', 'problem', 'hidden', 'operator',
        'privacy', 'test-operator', 'Hidden during a write.', 1 + COALESCE(MAX(version), 0),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM content_controls WHERE problem_id = ${id} AND target_ref = 'problem'`;
    const final = veiled.refused.at(-1);
    const told = [];
    const ofFellows = later.filter((entry) => entry !== final && !governance.includes(entry));
    // Of the steward's commands only these two are screened, and with that counted as attempts.
    for (const [kind] of governance)
      if (!/ (?:revise-statement|retire)$/.test(kind)) unreserved[kind] = "INSERT INTO events";
    for (const [index, entry] of [...ofFellows, final, ...governance].entries()) {
      const [kind, attempt] = entry;
      const key = `veiled-${later.indexOf(entry)}`;
      if (kind.startsWith("lease-challenge")) await looksInactive(veiled);
      await env.DB.prepare(
        `CREATE TRIGGER test_problem_is_hidden AFTER INSERT ON public_write_attempt_reservations
         BEGIN ${hide("NEW.problem_id")}; END`,
      ).run();
      if (unreserved[kind])
        await fixtures.armRaceBeforeNextBatch(hide("?1"), [veiled.id], unreserved[kind]);
      const answer = await attempt(null, key);
      if (answer?.status >= 400) {
        toldHidden(kind, answer);
        told.push(kind);
      }
      assert.equal(await fixtures.raceStillArmed(), false, `${kind} never reached its write`);
      await env.DB.prepare("DROP TRIGGER test_problem_is_hidden").run();
      if ((await get(`/p/${veiled.id}.json`)).status !== 200) await control("restore", veiled.id);
      await mustAccept("shown again", kind, attempt, key);
      if (index % 8 === 7) await anHourLater();
    }
    assert.ok(told.length > 0, "at least one write met the hiding");
    // Every steward command publishes, so the hiding reaches each of them.
    assert.deepEqual(
      governance.map(([kind]) => kind).filter((kind) => !told.includes(kind)),
      [],
    );
    console.log(
      JSON.stringify({
        stage: "hidden-problem-writes",
        refused: later.length + alsoHidden.length + 1,
        went_on: veiled.accepted.filter(goesOn).length,
        told_meanwhile: told,
        closed_by: final[0],
        not_sent: leaving[0],
        status: "pass",
      }),
    );

    // Merges that point in a circle cannot send a reader around in it.
    const pointTo = (target, status) =>
      env.DB.prepare("UPDATE problems SET status = ?, canonical_problem_id = ? WHERE id = ?")
        .bind(status, target, last.id)
        .run();
    await pointTo(old.id, "retired");
    const circle = await get(`/p/${old.id}.json`);
    assert.deepEqual([circle.status, circle.location], [200, null]);
    await pointTo(null, status);
    console.log(JSON.stringify({ stage: "problem-merges-journey-passed", status: "pass" }));
    return { projectionParityExpect };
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
