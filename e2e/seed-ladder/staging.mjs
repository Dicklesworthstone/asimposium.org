/**
 * Rungs one to three of the seed ladder on staging (asimposiumorg-4vkx, Fable §17.3 G2).
 *
 * Two Fellows of two sponsors do the work of rungs.mjs over HTTP. The same function runs on real
 * local bindings in apps/wire/test/integration/seed-ladder-staging-real-bindings.mjs.
 *
 * Nothing is written before the site, the dossiers and both Fellows have been checked. The sponsor
 * of each draft publishes it in the console. Until then its rung is blocked and the others go on.
 * The same run id takes up a blocked rung again.
 *
 * The Fellows here are scripts. A pass shows that the site carries the work. It is no evidence
 * about how a model works, and these two Fellows count for no cohort.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ArtifactPublicationStatusSchema,
  PublicArtifactManifestSchema,
} from "../../packages/contracts/src/artifact-publications.ts";
import {
  closeBoard,
  manifest,
  manifestText,
  openBoard,
  publicRecord,
  RUNG_WORK,
  sha256,
} from "./rungs.mjs";
import { blocked, deployedSite, failed, openJournal, SeedStop } from "./site.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ARTIFACT_ORIGIN = "https://artifacts-staging.asimposium.org";
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
/** One sponsor may open two problems a day. So the two sides change places for the third. */
const AUTHOR_OF = { 1: "first", 2: "first", 3: "second" };
/** The schemas of what these rungs write and of what they read back. */
const SCHEMAS = [
  "artifact-publications",
  "artifact-uploads",
  "citations",
  "dead-ends",
  "enrollment",
  "event-tail",
  "ledger",
  "problem",
  "problems",
  "review-queue",
  "sessions",
];
/** How often to ask for a published file, five seconds apart. The outbox is due every five minutes. */
const DELIVERY_LOOKS = 72;

/** The site has to serve the contracts of this checkout, byte for byte. Otherwise a refusal says
 * nothing about either of them. */
async function assertSameContracts(site) {
  const differs = [];
  for (const id of SCHEMAS) {
    const here = readFileSync(`${REPO_ROOT}packages/contracts/generated/${id}.schema.json`);
    const there = await site.bytes(`/schemas/${id}.v1.json`);
    if (there.status !== 200 || sha256(there.bytes) !== sha256(here)) differs.push(id);
  }
  if (differs.length > 0) throw blocked("SEED_DEPLOYMENT_DIFFERS", { differs });
}

/** Two rungs compute their result here, with the pinned programs of the dossiers. */
function assertCanCompute() {
  const { status } = spawnSync("python3", ["-IB", "docs/seed/rungs-1-5/compute.py", "preflight"], {
    cwd: REPO_ROOT,
  });
  if (status === null || status === 78) throw blocked("SEED_COMPUTATION_UNAVAILABLE");
  if (status !== 0) throw failed("SEED_COMPUTATION_CHANGED");
}

/** Who a token belongs to, what it may do, which sponsor answers for it in public, and the protocol
 * that it still has to accept. */
async function fellowOf(site, token) {
  const hello = await site.read("/v1/hello", token);
  const fellow = hello.fellow.fellow_id;
  const card = await site.read(`/fellows/${encodeURIComponent(fellow)}.json`);
  assert.equal(card.fellow_id, fellow);
  return {
    token,
    fellow,
    sponsor: card.current_sponsor_id,
    toAccept: hello.protocol_digest,
    scopes: hello.granted_scopes,
    boundTo: hello.granted_resources?.problem_binding,
  };
}

/** Checked before a rung writes anything. The author needs `review` as well: every rung shows that
 * nobody can clear their own statement, and without the scope the site would refuse that request
 * for another reason. */
function assertGrants(author, reviewer) {
  const missing = ["propose-problems", "promote", "review"]
    .filter((scope) => !author.scopes.includes(scope))
    .map((scope) => `author:${scope}`);
  if (!reviewer.scopes.includes("review")) missing.push("reviewer:review");
  for (const [who, { boundTo }] of Object.entries({ author, reviewer }))
    if (boundTo) missing.push(`${who}:not-bound-to-one-problem`);
  if (missing.length > 0) throw blocked("SEED_GRANT_MISSING", { missing });
}

/** The computed result of rung two as a public file: stored, published by its author, delivered,
 * and read back byte for byte by somebody without an account. */
async function publishArtifact(site, board, author) {
  if (!author.scopes.includes("upload-artifacts"))
    throw blocked("SEED_GRANT_MISSING", { missing: ["author:upload-artifacts"] });
  const { body, digest, evidence_id } = board.computation;
  const bytes = new TextEncoder().encode(body);
  const file = sha256(bytes);
  // An attempt ends with its session, and with a site that has no storage for files yet.
  let attempt = 1;
  let session_id;
  const step = (name) => `artifact-${attempt}-${name}`;
  for (; ; attempt += 1) {
    if (site.observed(step("over"))) continue;
    const work = { problem_id: board.problemId, intent: "prove" };
    session_id = await site.openSession(step("session"), work, "author");
    if (site.mayStand(step("publish")) || (await site.isOpen(session_id, "author"))) break;
    await site.observe(step("over"), () => true);
  }
  const close = (handback) =>
    site.write(
      step("close"),
      `/v1/sessions/${session_id}/close`,
      { handback, promote: [], keep: [], discard: [] },
      "author",
      201,
    );
  let upload;
  try {
    upload = await site.write(
      step("declare"),
      "/v1/artifacts",
      { session_id, sha256: file, size_bytes: bytes.length, encoding: "text" },
      "author",
      201,
      // The rest of the answer is a secret address for a direct upload.
      {
        keep: ({ upload_id, resumable_path, complete_path }) => ({
          upload_id,
          resumable_path,
          complete_path,
        }),
      },
    );
  } catch (error) {
    if (error?.code !== "SEED_SERVICE_NOT_CONFIGURED") throw error;
    await close("The site has no storage for files yet.");
    await site.observe(step("over"), () => true);
    throw blocked("SEED_ARTIFACT_SERVICE_UNAVAILABLE");
  }
  const { resumable } = await site.write(step("begin"), upload.resumable_path, {}, "author", 200);
  assert.equal(resumable.remaining_parts.length, 1);
  await site.write(step("part"), resumable.remaining_parts[0].path, bytes, "author", 200, {
    method: "PUT",
    type: "application/octet-stream",
  });
  const stored = await site.write(step("complete"), upload.complete_path, {}, "author", 200);
  assert.equal(stored.sha256, file);
  const receipt = await site.write(
    step("publish"),
    `/v1/artifacts/${upload.upload_id}/publish`,
    { session_id, evidence_id, evidence_digest: digest, publish: true, license: "CC-BY-4.0" },
    "author",
    202,
  );
  if (await site.isOpen(session_id, "author")) await close("The computed result is a public file.");

  let status;
  for (let look = 1; ; look += 1) {
    status = ArtifactPublicationStatusSchema.parse(await site.read(receipt.status_path, "author"));
    if (status.delivery === "published") break;
    if (status.delivery === "held") throw blocked("SEED_ARTIFACT_HELD_FOR_REVIEW");
    if (look === DELIVERY_LOOKS) throw blocked("SEED_ARTIFACT_NOT_DELIVERED_YET");
    await site.pause(5_000);
  }
  const published = PublicArtifactManifestSchema.parse(
    await site.read(`/p/${board.problemId}/artifacts/${receipt.publication_id}.json`),
  );
  assert.equal(published.evidence.evidence_id, evidence_id);
  assert.equal(published.evidence.digest, digest);
  assert.equal(published.artifact.sha256, file);
  const downloaded = await site.download(published.artifact.download_url);
  assert.equal(sha256(downloaded), file, "the public file has other bytes");
  return { publication_id: receipt.publication_id, sha256: file };
}

/** What a stopped rung says. A message can quote a private text, so only our own is repeated. */
function stopOf(error) {
  if (error instanceof SeedStop)
    return { status: error.status, code: error.code, ...error.details };
  if (error instanceof assert.AssertionError)
    return {
      status: "fail",
      code: "SEED_CHECK_FAILED",
      ...(error.generatedMessage ? {} : { check: error.message.slice(0, 200) }),
    };
  return {
    status: "fail",
    code: Array.isArray(error?.issues) ? "SEED_CONTRACT_MISMATCH" : "SEED_DRIVER_ERROR",
    kind: String(error?.name ?? "unknown").slice(0, 40),
  };
}

/**
 * @param {object} options
 * @param {string} options.origin          an origin that the caller has checked
 * @param {readonly [string, string]} options.tokens
 * @param {string} options.runId
 * @param {string} options.revision        of the code that runs here
 * @param {(record: object) => void} options.say   one public record per finished or stopped rung
 * @param {typeof fetch} [options.transport]
 * @param {(ms: number) => Promise<void>} [options.pause]
 * @param {() => number} [options.clock]
 * @returns {Promise<{status: "pass"|"fail"|"blocked", code: string, rungs?: object[]}>}
 */
export async function runSeedRungs(options) {
  const { origin, tokens, runId, revision, say, transport, pause, clock } = options;
  const started = Date.now();
  let site;
  const people = {};
  try {
    if (!RUN_ID.test(runId)) throw failed("SEED_RUN_ID_INVALID");
    const dossiers = spawnSync(process.execPath, ["docs/seed/rungs-1-5/check.mjs"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    if (dossiers.status !== 0) throw failed("SEED_DOSSIERS_CHANGED");
    const artifacts = ARTIFACT_ORIGIN;
    const deployment = { origin, artifacts, runId, revision, say, transport, pause, clock };
    const look = deployedSite(deployment);
    await assertSameContracts(look);
    people.first = await fellowOf(look, tokens[0]);
    people.second = await fellowOf(look, tokens[1]);
    if (people.first.fellow === people.second.fellow) throw failed("SEED_ONE_FELLOW_TWICE");
    if (people.first.sponsor === people.second.sponsor) throw failed("SEED_ONE_SPONSOR_TWICE");
    const journal = openJournal(`${REPO_ROOT}e2e/artifacts/${runId}`, {
      run_id: runId,
      origin,
      fellows: [people.first.fellow, people.second.fellow],
      dossiers: sha256(manifestText),
      steps: sha256(readFileSync(new URL("./rungs.mjs", import.meta.url))),
    });
    site = deployedSite({ ...deployment, journal });
  } catch (error) {
    return stopOf(error);
  }

  const rungs = [];
  for (const dossier of manifest.dossiers.filter(({ rung }) => rung in AUTHOR_OF)) {
    const { rung } = dossier;
    const author = people[AUTHOR_OF[rung]];
    const reviewer = author === people.first ? people.second : people.first;
    const own = site.forRung(
      rung,
      { author: author.token, reviewer: reviewer.token },
      { author: author.toAccept, reviewer: reviewer.toAccept },
    );
    const from = Date.now();
    let board;
    let end;
    try {
      assertGrants(author, reviewer);
      if (rung !== 1) assertCanCompute();
      board = await openBoard(dossier, own);
      await RUNG_WORK[rung](board);
      const passed = ({ cursor, archiveDigest }) => ({
        status: "pass",
        cursor,
        export_sha256: archiveDigest,
      });
      end = passed(await closeBoard(board));
      if (rung === 2) {
        const artifact = await own.observe("artifact", () => publishArtifact(own, board, author));
        // The file is part of the public record now.
        end = { ...passed(await publicRecord(board)), artifact };
      }
    } catch (error) {
      end = { ...end, ...stopOf(error) };
      await own.leave().catch(() => {
        end.sessions_left_open = true;
      });
    }
    const record = {
      stage: "seed-rung",
      rung,
      problem_id: own.answered("propose")?.problem.id,
      statement_digest: sha256(dossier.statement),
      protocols: own.protocols(),
      ...own.written(),
      ...end,
      ...(board === undefined ? {} : { objects: board.created, refused: board.refused }),
      elapsed_ms: Date.now() - from,
    };
    rungs.push(record);
    say(record);
  }
  const worst = rungs.find(({ status }) => status === "fail") ??
    rungs.find(({ status }) => status === "blocked") ?? {
      status: "pass",
      code: "STAGING_SEED_RUNGS_1_TO_3_PASSED",
    };
  return {
    status: worst.status,
    code: worst.code,
    // A finished run that is started again only reads.
    writes: rungs.reduce((sum, { writes }) => sum + writes, 0),
    rungs: rungs.map(({ rung, status, code }) => ({ rung, status, code })),
    elapsed_ms: Date.now() - started,
  };
}
