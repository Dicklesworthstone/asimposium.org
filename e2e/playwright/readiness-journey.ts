import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  ClaimFaceResponseSchema,
  ClaimsListResponseSchema,
  canonicalReadinessReceipt,
  ProblemFaceResponseSchema,
  ProblemIdSchema,
  type PromoteResponse,
  REQUIRED_READINESS_PROOFS,
  ReadinessRevisionSchema,
  ReadinessStatusSchema,
  readinessReceiptProblem,
  SponsorIdSchema,
  STAGING_AGORA_ORIGIN,
  STAGING_STOA_ORIGIN,
} from "@asimposium/contracts";
import { containsCredentialShape } from "@asimposium/contracts/diagnostic-safety";
import { EventTailResponseSchema } from "@asimposium/contracts/event-tail";
import type { Page } from "@playwright/test";
import {
  buildReadinessReceipt,
  checkJourney,
  evidenceDigest,
  readEvidenceFile,
} from "../../scripts/build-readiness-receipt.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const artifacts = join(root, "e2e/artifacts");
const userAgent = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
const component = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}(?![\s\S])/;
export const rehearsalMarker = " [Readiness rehearsal]";
const assignment = `For every integer n with 0 <= n <= 1000, n squared has the same parity as n.${rehearsalMarker}`;
export const rehearsalClaim = {
  kind: "conjecture",
  statement: "For integers n from 0 through 1000, n squared has the same parity as n.",
  falsifier: "An integer n in that range with n and n squared of opposite parity.",
} as const;

interface Target {
  agoraOrigin: string;
  workerOrigin: string;
  problemId: string;
  runId: string;
}

interface Options {
  fixture: boolean;
  revision: string;
  expires: string;
  sponsor: string;
  pipelineRun?: string;
  workerDeployment?: string;
  agoraDeployment?: string;
}

export class ReadinessFailure extends Error {
  blocked: boolean;
  constructor(code: string, blocked = false) {
    super(code);
    this.blocked = blocked;
  }
}

function requireFact(condition: unknown, code: string): asserts condition {
  if (!condition) throw new ReadinessFailure(code);
}

export function hostedOptions(env: NodeJS.ProcessEnv): Options {
  const revision = env.ASIMPOSIUM_SOURCE_REVISION;
  const expires = env.ASIMPOSIUM_READINESS_EXPIRES_AT;
  const sponsor = env.ASIMPOSIUM_READINESS_SPONSOR_ID;
  const pipelineRun = env.ASIMPOSIUM_READINESS_PIPELINE_RUN;
  const workerDeployment = env.ASIMPOSIUM_READINESS_WORKER_DEPLOYMENT;
  const agoraDeployment = env.ASIMPOSIUM_READINESS_AGORA_DEPLOYMENT;
  if (!revision || !expires || !pipelineRun || !sponsor || !workerDeployment || !agoraDeployment)
    throw new ReadinessFailure("READINESS_DEPLOYMENT_INPUTS_MISSING", true);
  return {
    fixture: false,
    revision,
    expires,
    pipelineRun,
    sponsor,
    workerDeployment,
    agoraDeployment,
  };
}

export function validateTarget(input: Target, options: Options) {
  const loopback = (origin: string) =>
    /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) && new URL(origin).origin === origin;
  requireFact(
    component.test(input.runId) &&
      !containsCredentialShape(input.runId) &&
      ProblemIdSchema.safeParse(input.problemId).success &&
      SponsorIdSchema.safeParse(options.sponsor).success &&
      ReadinessRevisionSchema.safeParse(options.revision).success &&
      Date.parse(options.expires) > Date.now() &&
      new Date(options.expires).toISOString() === options.expires &&
      (options.fixture
        ? loopback(input.workerOrigin) &&
          loopback(input.agoraOrigin) &&
          input.workerOrigin !== input.agoraOrigin
        : input.workerOrigin === STAGING_STOA_ORIGIN &&
          input.agoraOrigin === STAGING_AGORA_ORIGIN &&
          options.pipelineRun &&
          component.test(options.pipelineRun) &&
          !containsCredentialShape(options.pipelineRun) &&
          options.pipelineRun !== input.runId),
    "READINESS_SCOPE_INVALID",
  );
}

/** Use the sanctioned pipeline's own deployment records. A preview URL by
 * itself supplies no authority to send Google credentials or publish. */
export function releaseDigest(raw: Buffer, options: Options) {
  const records = raw
    .toString("utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const deployed = records.filter((r) => r.record === "deployment");
  requireFact(
    deployed.length === 2 &&
      deployed[0].provider === "cloudflare" &&
      deployed[1].provider === "vercel" &&
      deployed[0].deployment_id !== deployed[1].deployment_id &&
      deployed[0].deployment_id === options.workerDeployment &&
      deployed[1].deployment_id === options.agoraDeployment &&
      records.every(
        (r) =>
          r.suite === "ci-pipeline" &&
          r.run_id === options.pipelineRun &&
          r.revision === options.revision &&
          r.runner === deployed[0].runner &&
          ["manual", "cloudflare-workers-builds"].includes(r.runner),
      ) &&
      deployed.every(
        (r) =>
          r.status === "ready" &&
          typeof r.deployment_id === "string" &&
          r.deployment_id.length > 0 &&
          Date.parse(r.observed_at) <= Date.now(),
      ) &&
      Date.parse(deployed[0].observed_at) <= Date.parse(deployed[1].observed_at),
    "READINESS_DEPLOYMENT_MISMATCH",
  );
  return evidenceDigest(JSON.stringify(deployed));
}

function deployment(options: Options) {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  requireFact(head === options.revision, "READINESS_CHECKOUT_CHANGED");
  if (options.fixture) return evidenceDigest(`fixture-${head}`);
  const directory = join(artifacts, options.pipelineRun as string);
  try {
    requireFact(realpathSync(directory) === directory, "READINESS_DEPLOYMENT_PATH");
    return releaseDigest(readEvidenceFile(join(directory, "ci-pipeline.jsonl")), options);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new ReadinessFailure("READINESS_DEPLOYMENT_MISSING", true);
    throw error;
  }
}

async function read(url: string) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: { "User-Agent": userAgent, "Cache-Control": "no-cache" },
  });
  requireFact(response.status === 200, "READINESS_PUBLIC_FACE_UNAVAILABLE");
  return response.text();
}

export function checkPlanes(worker: string, agora: string, input: Target, options: Options) {
  const capabilities = JSON.parse(worker);
  const health = JSON.parse(agora);
  requireFact(
    capabilities.origin === input.workerOrigin && health.agora?.reachability === "serving",
    "READINESS_PLANE_MISMATCH",
  );
  // An unqualified deployment cannot report a receipt revision yet. Compare
  // its actual coarse states, keeping the provider attestations independent.
  if (!options.fixture) {
    const status = ReadinessStatusSchema.parse(capabilities.readiness);
    const flag = status.status === "ready" ? "ready" : "not_ready";
    requireFact(
      health.stoa?.capabilities_reachability === "reachable" &&
        health.ledger?.product_readiness === flag &&
        health.ledger?.research_writes === flag &&
        isDeepStrictEqual(health.ledger?.readiness, status) &&
        (status.status === "ready"
          ? evidenceDigest(canonicalReadinessReceipt(status.receipt)) === status.receipt_sha256 &&
            readinessReceiptProblem(status.receipt, {
              origin: input.workerOrigin,
              revision: options.revision,
              now: Date.now(),
            }) === undefined
          : ["receipt_unconfigured", "expired_evidence"].includes(status.reason)),
      "READINESS_RELEASE_FLAGS_MISMATCH",
    );
  }
}

async function observePlanes(input: Target, options: Options) {
  const release = deployment(options);
  const [worker, agora] = await Promise.all([
    read(`${input.workerOrigin}/capabilities`),
    read(`${input.agoraOrigin}/api/health`),
  ]);
  checkPlanes(worker, agora, input, options);
  return {
    release_sha256: release,
    capabilities_sha256: evidenceDigest(worker),
    health_sha256: evidenceDigest(agora),
  };
}

export async function beginReadiness(target: Target, options: Options) {
  const { agoraOrigin, workerOrigin, problemId, runId } = target;
  const input = { agoraOrigin, workerOrigin, problemId, runId };
  validateTarget(input, options);
  requireFact(realpathSync(join(root, "e2e")) === join(root, "e2e"), "READINESS_ARTIFACT_PATH");
  mkdirSync(artifacts, { recursive: true, mode: 0o700 });
  requireFact(realpathSync(artifacts) === artifacts, "READINESS_ARTIFACT_PATH");
  const directory = join(artifacts, input.runId);
  const planes = await observePlanes(input, options);
  const boardUrl = `${input.workerOrigin}/p/${input.problemId}`;
  const board = async () =>
    ProblemFaceResponseSchema.parse(JSON.parse(await read(`${boardUrl}.json`)));
  const before = await board();
  const claims = ClaimsListResponseSchema.parse(JSON.parse(await read(`${boardUrl}/claims.json`)));
  requireFact(
    before.problem === input.problemId &&
      before.problem_status === "active" &&
      before.items.some((item) => item.kind === "problem-statement" && item.body === assignment) &&
      claims.problem_id === input.problemId &&
      !claims.claims.length &&
      !claims.next_after,
    "READINESS_UNEXPECTED_BOARD",
  );
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new ReadinessFailure("READINESS_RUN_ALREADY_USED", true);
    throw error;
  }
  function assertTarget(actual: Target) {
    requireFact(
      actual.workerOrigin === workerOrigin &&
        actual.agoraOrigin === agoraOrigin &&
        actual.problemId === problemId &&
        actual.runId === runId &&
        Date.parse(options.expires) > Date.now(),
      "READINESS_TARGET_CHANGED",
    );
  }
  const facts: { observed_at: string; observation: unknown }[] = [];
  function record(id: (typeof REQUIRED_READINESS_PROOFS)[number]["proof_id"], observation: object) {
    requireFact(id === REQUIRED_READINESS_PROOFS[facts.length]?.proof_id, "READINESS_STEP_ORDER");
    facts.push({
      observed_at: new Date().toISOString(),
      observation: { release_sha256: planes.release_sha256, ...observation },
    });
  }
  async function publicReadback(
    receipt: PromoteResponse,
    page: Page,
    canary: string,
    privateId: string,
  ) {
    const { seq, claim_id, version } = receipt;
    const path = `/p/${input.problemId}/claims/${claim_id}@${version}`;
    const tail = EventTailResponseSchema.parse(
      JSON.parse(await read(`${boardUrl}/events.json?since=${seq - 1}&through=${seq}&limit=1`)),
    );
    const row = tail.events[0];
    requireFact(
      row &&
        tail.events.length === 1 &&
        tail.page_end.since === seq - 1 &&
        tail.page_end.through === seq &&
        tail.page_end.problem_id === input.problemId &&
        row.problem_id === input.problemId &&
        row.seq === seq,
      "READINESS_WRONG_DELTA",
    );
    const json = await read(`${input.workerOrigin}${path}.json`);
    const face = ClaimFaceResponseSchema.parse(JSON.parse(json));
    const detail = face.items.find((item) => item.kind === "claim-detail");
    requireFact(detail && face.problem === input.problemId, "READINESS_MISSING_DETAIL");
    const item = JSON.parse(detail.body);
    const event = row.event;
    requireFact(
      event &&
        item.claim_id === event.object_id &&
        item.version === event.object_version &&
        item.seq === row.seq &&
        item.fellow === event.actor.fellow_id &&
        item.session === event.actor.session_id &&
        item.sponsor === event.actor.sponsor_id,
      "READINESS_CLAIM_ATTRIBUTION",
    );
    const markdown = await read(`${input.workerOrigin}${path}.md`);
    const response = await page.goto(input.agoraOrigin + path, { waitUntil: "load" });
    requireFact(
      response?.status() === 200 &&
        decodeURIComponent(page.url()) === input.agoraOrigin + path &&
        (await page
          .getByRole("heading", { name: `${claim_id}@${version}`, exact: true })
          .isVisible()),
      "READINESS_WRONG_HTML_VERSION",
    );
    const html = await page.content();
    requireFact(
      [json, markdown, html].every((text) => !text.includes(canary) && !text.includes(privateId)),
      "READINESS_WORKSHOP_LEAK",
    );
    function content(text: string) {
      const { statement, falsifier } = rehearsalClaim;
      requireFact(
        text.includes(statement) && text.includes(falsifier),
        "READINESS_PUBLIC_COPY_MISMATCH",
      );
      return evidenceDigest(JSON.stringify([statement, falsifier]));
    }
    record("diptych_delta_visible", {
      problem_id: row.problem_id,
      session_id: event.actor.session_id,
      fellow_id: event.actor.fellow_id,
      sponsor_id: event.actor.sponsor_id,
      claim_id: event.object_id,
      version: event.object_version,
      seq: row.seq,
      event: event.type,
      object_kind: event.object_kind,
      json_sha256: evidenceDigest(JSON.stringify([item.statement, item.falsifier])),
      markdown_sha256: content(markdown),
      html_sha256: content(await page.locator("main").innerText()),
    });
  }
  async function finish() {
    const after = await observePlanes(input, options);
    requireFact(
      after.release_sha256 === planes.release_sha256 &&
        after.capabilities_sha256 === planes.capabilities_sha256,
      "READINESS_RELEASE_CHANGED",
    );
    checkJourney(
      facts.map((f) => f.observation),
      options.revision,
    );
    requireFact(
      Date.parse(options.expires) > Date.now() && realpathSync(directory) === directory,
      "READINESS_RUN_EXPIRED_OR_MOVED",
    );
    for (const [index, proof] of REQUIRED_READINESS_PROOFS.entries()) {
      const value = {
        ...proof,
        record: "readiness_observation",
        mode: options.fixture ? "fixture" : "mock_free",
        origin: input.workerOrigin,
        environment: options.fixture ? "local" : "staging",
        revision: options.revision,
        run_id: input.runId,
        result: "pass",
        expires_at: options.expires,
        ...facts[index],
      };
      writeFileSync(join(directory, `${proof.proof_id}.json`), `${JSON.stringify(value)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
    }
    if (options.fixture) return null;
    const scope = { origin: input.workerOrigin, revision: options.revision, runId: input.runId };
    return evidenceDigest(buildReadinessReceipt(directory, scope));
  }
  const phase = () => REQUIRED_READINESS_PROOFS[facts.length]?.proof_id ?? "close_and_reduce";
  return { record, publicReadback, finish, board, before, planes, options, assertTarget, phase };
}
