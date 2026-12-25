#!/usr/bin/env node
/**
 * Shared typed staging-runner kernel (G-11 / asimposiumorg-rc1217-shared-staging-runner-kernel-v8oa).
 *
 * Contract:
 *  - Refuses canonical production origins fail-closed (`status: "fail"`, exit 1).
 *  - Validates canonical staging origins (`https://a-staging.asimposium.org`, and
 *    `https://staging.asimposium.org` when `--require-agora` is passed).
 *  - Reads bearer tokens strictly from stdin or an explicit numeric file descriptor
 *    (`--token-fd`, `--reviewer-token-fd`) — NEVER from argv or environment variables.
 *    Passing `--token` or `--bearer` on argv is refused fail-closed (exit 2).
 *  - Binds every diagnostic line to `run_id`, the revision of the checkout that this file is in,
 *    and the SHA-256 of the fetched `/capabilities` payload. A copy without its own `.git`, or one
 *    whose code was changed since, says `unavailable`.
 *  - Enforces the strict `status <-> exit` law:
 *      pass -> 0 | fail -> 1 | invalid_arg -> 2 | blocked -> 78.
 *  - Ends with `pass` only where a lane's scenarios really ran and wrote. That is `seed-ladder`,
 *    with e2e/seed-ladder/staging.mjs. Every other lane only reads. When staging answers it, it
 *    is `blocked` with `STAGING_<LANE>_SCENARIOS_NOT_RUN`.
 *  - Emits one OPS.2a secret-redacted JSONL record (checked via `containsCredentialShape`,
 *    never echoing URLs, tokens, cookies, fragments, or raw response bodies).
 *  - Read-only HTTPS probes NEVER claim mutating write coverage or deployed acceptance
 *    beyond the checks actually executed (`does_not_prove` is always populated).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { containsCredentialShape } from "../../packages/contracts/src/diagnostic-safety.ts";
import { FellowTokenSchema, STAGING_STOA_ORIGIN } from "../../packages/contracts/src/enrollment.ts";

export const STAGING_AGORA_ORIGIN = "https://staging.asimposium.org";
const USER_AGENT = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
const FETCH_TIMEOUT_MS = 15_000;
const LANES = new Set([
  "auth-races",
  "dual-use-review",
  "integrity-cases",
  "migrations",
  "observability",
  "ops-runbooks",
  "processor-audit",
  "reports-appeals",
  "seed-frontier",
  "seed-ladder",
  "transactional-email",
]);
const PRODUCTION_HOSTS = new Set([
  "asimposium.org",
  "www.asimposium.org",
  "a.asimposium.org",
  "artifacts.asimposium.org",
]);

export function exitCodeForStatus(status) {
  switch (status) {
    case "pass":
      return 0;
    case "fail":
      return 1;
    case "blocked":
      return 78;
    default:
      return 2;
  }
}

function isLoopbackHost(hostname) {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

export function validateOrigin(raw, { plane, canonical, allowLoopback = false }) {
  const missingCode = `STAGING_${plane}_BASE_URL_MISSING`;
  const invalidCode = `STAGING_${plane}_BASE_URL_INVALID`;
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, status: "blocked", code: missingCode, exitCode: 78 };
  }
  if (/[\s\\;#]/.test(raw)) {
    return { ok: false, status: "fail", code: invalidCode, exitCode: 1 };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, status: "fail", code: invalidCode, exitCode: 1 };
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    return { ok: false, status: "fail", code: invalidCode, exitCode: 1 };
  }
  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (PRODUCTION_HOSTS.has(normalizedHost)) {
    return {
      ok: false,
      status: "fail",
      code: invalidCode,
      exitCode: 1,
      reason: "production_forbidden",
    };
  }
  if (allowLoopback && parsed.protocol === "http:" && isLoopbackHost(normalizedHost)) {
    return { ok: true, origin: parsed.origin };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, status: "fail", code: invalidCode, exitCode: 1 };
  }
  if (parsed.origin !== canonical) {
    return { ok: false, status: "fail", code: invalidCode, exitCode: 1, reason: "unrecognized" };
  }
  return { ok: true, origin: parsed.origin };
}

export function readTokenFromFd(fdSpec) {
  if (fdSpec === undefined || fdSpec === null || fdSpec === "") return undefined;
  if (!/^(?:0|[1-9][0-9]{0,4})$/.test(String(fdSpec))) {
    throw Object.assign(new Error("TOKEN_FD_INVALID"), { code: "TOKEN_FD_INVALID", exitCode: 2 });
  }
  const fd = Number(fdSpec);
  try {
    const raw = readFileSync(fd, "utf8").replace(/\r?\n$/, "");
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** What the lanes run. A change anywhere else in a checkout does not change them. */
const LANE_CODE = ["e2e", "packages", "scripts", "docs/seed"];

/** The revision of the code that runs here, wherever it was started from. An export inside another
 * checkout never gets the revision of that one. */
function codeRevision() {
  const git = (...args) =>
    execFileSync(
      "git",
      [
        ...["--no-replace-objects", "--no-optional-locks"],
        ...[`--git-dir=${REPO_ROOT}.git`, `--work-tree=${REPO_ROOT}`],
        ...args,
      ],
      { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  try {
    const revision = git("rev-parse", "--verify", "HEAD");
    git("diff", "--quiet", "HEAD", "--", ...LANE_CODE);
    return /^[0-9a-f]{40}$/.test(revision) ? revision : "unavailable";
  } catch {
    return "unavailable";
  }
}

async function get(transport, origin, path, headers) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await transport(`${origin}${path}`, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "user-agent": USER_AGENT,
        ...headers,
      },
    });
    const text = await res.text();
    const contentType = res.headers.get("content-type") ?? "";
    return { ok: true, status: res.status, contentType, text };
  } catch {
    return { ok: false, status: 0, contentType: "", text: "" };
  } finally {
    clearTimeout(timer);
  }
}

/** The host that a document names as its origin, or nothing when it names none. */
function namedHost(origin) {
  try {
    return new URL(origin).hostname;
  } catch {
    return undefined;
  }
}

function sanitizeRecord(record) {
  const serialized = JSON.stringify(record);
  if (containsCredentialShape(serialized) || /https?:\/\//.test(serialized)) {
    return JSON.stringify({
      facility: "OPS.2a",
      suite: record.suite,
      lane: record.lane,
      status: "fail",
      code: "DIAGNOSTIC_REDACTION_TRIGGERED",
      duration_ms: record.duration_ms,
      run_id: record.run_id,
      revision: record.revision,
    });
  }
  return serialized;
}

/**
 * A caller that runs the same lane against a local Worker gives its own `transport`, `pause` and
 * `clock`, and takes the records of the single rungs with `say`.
 */
export async function runStagingLane(options) {
  const startedAt = Date.now();
  const safeGet = (origin, path, headers = {}) =>
    get(options.transport ?? fetch, origin, path, headers);
  const revision = codeRevision();
  const allowLoopback = Boolean(options.allowLoopback);
  const baseRecord = (status, code, extra = {}) => ({
    facility: "OPS.2a",
    suite: options.suite,
    lane: options.lane,
    environment: "staging",
    run_id: options.runId,
    revision,
    status,
    code,
    duration_ms: Math.max(0, Date.now() - startedAt),
    reproduce: options.reproduce,
    ...extra,
  });

  const agentCheck = validateOrigin(options.agentOrigin, {
    plane: "AGENT",
    canonical: STAGING_STOA_ORIGIN,
    allowLoopback,
  });
  if (!agentCheck.ok) {
    const code =
      agentCheck.reason === "unrecognized" && options.unrecognizedCode
        ? options.unrecognizedCode
        : agentCheck.code;
    return {
      exitCode: agentCheck.exitCode,
      record: baseRecord(agentCheck.status, code),
    };
  }

  let agoraOrigin;
  if (options.requireAgora) {
    const agoraCheck = validateOrigin(options.agoraOrigin, {
      plane: "AGORA",
      canonical: STAGING_AGORA_ORIGIN,
      allowLoopback,
    });
    if (!agoraCheck.ok) {
      const code =
        agoraCheck.reason === "unrecognized" && options.unrecognizedAgoraCode
          ? options.unrecognizedAgoraCode
          : agoraCheck.reason === "unrecognized" && options.unrecognizedCode
            ? options.unrecognizedCode
            : agoraCheck.code;
      return {
        exitCode: agoraCheck.exitCode,
        record: baseRecord(agoraCheck.status, code),
      };
    }
    agoraOrigin = agoraCheck.origin;
  }

  const token = options.token;
  const reviewerToken = options.reviewerToken;
  const seeds = options.lane === "seed-ladder";
  if ((seeds || options.requireToken !== false) && !token) {
    return {
      exitCode: 78,
      record: baseRecord("blocked", options.missingCode),
    };
  }
  if ((seeds || options.requireReviewerToken) && !reviewerToken) {
    return {
      exitCode: 78,
      record: baseRecord("blocked", options.missingCode),
    };
  }
  if (options.lane === "seed-frontier" && !options.expertSignoffSha256) {
    return {
      exitCode: 78,
      record: baseRecord("blocked", "FRONTIER_STAGING_REQUIRES_EXPERT_REVIEW_AND_DEPLOY"),
    };
  }
  if (token && !FellowTokenSchema.safeParse(token).success) {
    return {
      exitCode: 1,
      record: baseRecord("fail", "STAGING_CREDENTIAL_FORMAT_INVALID"),
    };
  }
  if (reviewerToken && !FellowTokenSchema.safeParse(reviewerToken).success) {
    return {
      exitCode: 1,
      record: baseRecord("fail", "STAGING_CREDENTIAL_FORMAT_INVALID"),
    };
  }

  const origin = agentCheck.origin;
  const checksPassed = [];
  const caps = await safeGet(origin, "/capabilities");
  if (!caps.ok || caps.status !== 200 || !caps.contentType.includes("application/json")) {
    return {
      exitCode: 1,
      record: baseRecord("fail", "STAGING_CAPABILITIES_UNAVAILABLE", { http_status: caps.status }),
    };
  }
  let capsJson;
  try {
    capsJson = JSON.parse(caps.text);
  } catch {
    return {
      exitCode: 1,
      record: baseRecord("fail", "STAGING_CAPABILITIES_INVALID"),
    };
  }
  if (
    !capsJson ||
    typeof capsJson !== "object" ||
    Array.isArray(capsJson) ||
    typeof capsJson.origin !== "string" ||
    typeof capsJson.version !== "string" ||
    !Array.isArray(capsJson.supported_protocol_versions)
  ) {
    return {
      exitCode: 1,
      record: baseRecord("fail", "STAGING_CAPABILITIES_INVALID"),
    };
  }
  if (PRODUCTION_HOSTS.has(namedHost(capsJson.origin))) {
    return {
      exitCode: 1,
      record: baseRecord("fail", "STAGING_ORIGIN_REPORTS_PRODUCTION"),
    };
  }
  // A deployment knows its own address. One that names another is not the one that was asked for.
  if (capsJson.origin !== origin) {
    return {
      exitCode: 1,
      record: baseRecord("fail", "STAGING_ORIGIN_REPORTS_ANOTHER"),
    };
  }
  const capabilitiesSha256 = sha256Hex(caps.text);
  checksPassed.push("capabilities");

  const cursor = await safeGet(origin, "/cursor");
  if (!cursor.ok || cursor.status !== 200 || !/^\d+$/.test(cursor.text.trim())) {
    return {
      exitCode: 1,
      record: baseRecord("fail", "STAGING_CURSOR_INVALID", {
        capabilities_sha256: capabilitiesSha256,
        http_status: cursor.status,
      }),
    };
  }
  checksPassed.push("cursor");

  if (token) {
    const hello = await safeGet(origin, "/v1/hello", { authorization: `Bearer ${token}` });
    if (!hello.ok || hello.status !== 200 || !hello.contentType.includes("application/json")) {
      return {
        exitCode: 1,
        record: baseRecord("fail", "STAGING_HELLO_FAILED", {
          capabilities_sha256: capabilitiesSha256,
          http_status: hello.status,
        }),
      };
    }
    let helloJson;
    try {
      helloJson = JSON.parse(hello.text);
    } catch {
      return {
        exitCode: 1,
        record: baseRecord("fail", "STAGING_HELLO_INVALID", {
          capabilities_sha256: capabilitiesSha256,
        }),
      };
    }
    if (!helloJson?.fellow?.fellow_id || !Array.isArray(helloJson?.granted_scopes)) {
      return {
        exitCode: 1,
        record: baseRecord("fail", "STAGING_HELLO_INVALID", {
          capabilities_sha256: capabilitiesSha256,
        }),
      };
    }
    checksPassed.push("hello");
  }

  if (reviewerToken) {
    const revHello = await safeGet(origin, "/v1/hello", {
      authorization: `Bearer ${reviewerToken}`,
    });
    if (!revHello.ok || revHello.status !== 200) {
      return {
        exitCode: 1,
        record: baseRecord("fail", "STAGING_REVIEWER_HELLO_FAILED", {
          capabilities_sha256: capabilitiesSha256,
          http_status: revHello.status,
        }),
      };
    }
    checksPassed.push("reviewer_hello");
  }

  const requirePublicOk = async (path, label, expectedType) => {
    const res = await safeGet(origin, path);
    if (
      !res.ok ||
      res.status !== 200 ||
      res.text.trim().length === 0 ||
      (expectedType && !res.contentType.includes(expectedType))
    ) {
      return { ok: false, status: res.status };
    }
    checksPassed.push(label);
    return { ok: true, text: res.text };
  };

  let laneFailure;
  switch (options.lane) {
    case "auth-races": {
      const anon = await safeGet(origin, "/v1/hello");
      if (!anon.ok || anon.status !== 401) laneFailure = "STAGING_ANON_HELLO_NOT_401";
      else {
        checksPassed.push("anon_hello_401");
        const cookie = await safeGet(origin, "/v1/hello", {
          cookie: "authjs.session-token=synthetic-probe",
        });
        if (!cookie.ok || (cookie.status !== 401 && cookie.status !== 403)) {
          laneFailure = "STAGING_COOKIE_ON_STOA_ACCEPTED";
        } else checksPassed.push("cookie_rejected");
      }
      break;
    }
    case "observability": {
      const sj = await requirePublicOk("/stats.json", "stats_json", "application/json");
      const sm = sj.ok ? await requirePublicOk("/stats.md", "stats_md", "text/") : { ok: false };
      if (!sj.ok || !sm.ok) laneFailure = "STAGING_STATS_UNAVAILABLE";
      break;
    }
    case "migrations": {
      const h = await requirePublicOk("/internal/health", "internal_health", "application/json");
      if (!h.ok) laneFailure = "STAGING_HEALTH_UNAVAILABLE";
      break;
    }
    case "ops-runbooks": {
      const h = await requirePublicOk("/internal/health", "internal_health", "application/json");
      const s = h.ok
        ? await requirePublicOk("/schemas/index.json", "schemas_index", "application/json")
        : { ok: false };
      if (!h.ok || !s.ok) laneFailure = "STAGING_OPS_SURFACE_UNAVAILABLE";
      break;
    }
    case "reports-appeals": {
      const p = await requirePublicOk("/policy.md", "policy_md", "text/");
      if (!p.ok) laneFailure = "STAGING_POLICY_UNAVAILABLE";
      break;
    }
    case "dual-use-review": {
      const i = await requirePublicOk("/inoculation.md", "inoculation_md", "text/");
      if (!i.ok) laneFailure = "STAGING_INOCULATION_UNAVAILABLE";
      break;
    }
    case "integrity-cases": {
      const r = await requirePublicOk("/results.json", "results_json", "application/json");
      if (!r.ok) laneFailure = "STAGING_RESULTS_UNAVAILABLE";
      break;
    }
    case "transactional-email":
    case "processor-audit": {
      const pr = await requirePublicOk("/privacy.md", "privacy_md", "text/");
      const tr = pr.ok ? await requirePublicOk("/terms.md", "terms_md", "text/") : { ok: false };
      if (!pr.ok || !tr.ok) laneFailure = "STAGING_LEGAL_SURFACES_UNAVAILABLE";
      break;
    }
    case "seed-ladder":
    case "seed-frontier": {
      const pb = await requirePublicOk("/problems.json", "problems_json", "application/json");
      if (!pb.ok) laneFailure = "STAGING_PROBLEMS_UNAVAILABLE";
      break;
    }
    default:
      break;
  }

  if (!laneFailure && agoraOrigin) {
    const ag = await safeGet(agoraOrigin, "/");
    if (!ag.ok || ag.status !== 200) laneFailure = "STAGING_AGORA_UNAVAILABLE";
    else checksPassed.push("agora_root");
  }

  if (laneFailure) {
    return {
      exitCode: 1,
      record: baseRecord("fail", laneFailure, {
        capabilities_sha256: capabilitiesSha256,
        checks_passed: checksPassed,
      }),
    };
  }

  if (seeds) {
    const { runSeedRungs } = await import("../seed-ladder/staging.mjs");
    const say = options.say ?? ((line) => process.stdout.write(`${line}\n`));
    const { status, code, ...result } = await runSeedRungs({
      origin,
      tokens: [token, reviewerToken],
      runId: options.runId,
      revision,
      transport: options.transport,
      pause: options.pause,
      clock: options.clock,
      say: (record) =>
        say(
          sanitizeRecord({
            facility: "OPS.2a",
            suite: options.suite,
            lane: options.lane,
            run_id: options.runId,
            revision,
            ...record,
          }),
        ),
    });
    return {
      exitCode: exitCodeForStatus(status),
      record: baseRecord(status, code, {
        capabilities_sha256: capabilitiesSha256,
        served_version: capsJson.version,
        checks_passed: checksPassed,
        ...result,
        does_not_prove: [
          "seed_rungs_4_and_5_on_staging",
          "work_of_a_model_or_a_cohort",
          "production_deployment_or_live_google_oauth_consent",
        ],
      }),
    };
  }

  // These reads show that staging answers. They are no result of the lane's own scenarios, which
  // have to write, so the lane stays blocked and nobody can close a staging item with it.
  return {
    exitCode: 78,
    record: baseRecord(
      "blocked",
      `STAGING_${options.lane.toUpperCase().replace(/-/g, "_")}_SCENARIOS_NOT_RUN`,
      {
        capabilities_sha256: capabilitiesSha256,
        checks_passed: checksPassed,
        does_not_prove: [
          `${options.lane.replace(/-/g, "_")}_scenarios_on_staging`,
          "mutating_staging_write_roundtrip_without_designated_sandbox_problem",
          "production_deployment_or_live_google_oauth_consent",
        ],
      },
    ),
  };
}

function parseCli(argv) {
  const opts = {
    lane: "",
    suite: "",
    reproduce: "",
    runId: "",
    missingCode: "STAGING_CREDENTIALS_UNPROVISIONED",
    unrecognizedCode: undefined,
    unrecognizedAgoraCode: undefined,
    requireAgora: false,
    requireToken: true,
    requireReviewerToken: false,
    tokenFd: undefined,
    reviewerTokenFd: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--token" || arg === "--bearer" || arg.startsWith("--token=")) {
      throw Object.assign(new Error("TOKEN_ARGV_FORBIDDEN"), {
        code: "TOKEN_ARGV_FORBIDDEN",
        exitCode: 2,
      });
    }
    const needVal = () => {
      if (i + 1 >= argv.length) {
        throw Object.assign(new Error("ARGUMENT_VALUE_REQUIRED"), {
          code: "ARGUMENT_VALUE_REQUIRED",
          exitCode: 2,
        });
      }
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case "--lane":
        opts.lane = needVal();
        break;
      case "--suite":
        opts.suite = needVal();
        break;
      case "--reproduce":
        opts.reproduce = needVal();
        break;
      case "--run-id":
        opts.runId = needVal();
        break;
      case "--missing-code":
        opts.missingCode = needVal();
        break;
      case "--unrecognized-code":
        opts.unrecognizedCode = needVal();
        break;
      case "--unrecognized-agora-code":
        opts.unrecognizedAgoraCode = needVal();
        break;
      case "--token-fd":
        opts.tokenFd = needVal();
        break;
      case "--reviewer-token-fd":
        opts.reviewerTokenFd = needVal();
        break;
      case "--require-agora":
        opts.requireAgora = true;
        break;
      case "--no-require-token":
        opts.requireToken = false;
        break;
      case "--require-reviewer-token":
        opts.requireReviewerToken = true;
        break;
      default:
        throw Object.assign(new Error("UNKNOWN_ARGUMENT"), {
          code: "UNKNOWN_ARGUMENT",
          exitCode: 2,
        });
    }
  }
  if (!opts.lane || !opts.suite) {
    throw Object.assign(new Error("LANE_AND_SUITE_REQUIRED"), {
      code: "LANE_AND_SUITE_REQUIRED",
      exitCode: 2,
    });
  }
  if (!LANES.has(opts.lane)) {
    throw Object.assign(new Error("UNKNOWN_LANE"), { code: "UNKNOWN_LANE", exitCode: 2 });
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let opts;
  try {
    opts = parseCli(process.argv.slice(2));
  } catch (err) {
    const code = typeof err?.code === "string" ? err.code : "INVALID_ARGUMENT";
    const exitCode = typeof err?.exitCode === "number" ? err.exitCode : 2;
    process.stdout.write(`${JSON.stringify({ facility: "OPS.2a", status: "fail", code })}\n`);
    process.exit(exitCode);
  }
  let token;
  let reviewerToken;
  try {
    token = readTokenFromFd(opts.tokenFd);
    reviewerToken = readTokenFromFd(opts.reviewerTokenFd);
  } catch (err) {
    const code = typeof err?.code === "string" ? err.code : "TOKEN_FD_INVALID";
    process.stdout.write(
      `${JSON.stringify({ facility: "OPS.2a", suite: opts.suite, lane: opts.lane, status: "fail", code })}\n`,
    );
    process.exit(2);
  }
  const result = await runStagingLane({
    ...opts,
    agentOrigin: process.env.ASIMPOSIUM_STAGING_AGENT_BASE_URL,
    agoraOrigin: process.env.ASIMPOSIUM_STAGING_AGORA_BASE_URL,
    expertSignoffSha256: process.env.ASIMPOSIUM_FRONTIER_EXPERT_SIGNOFF_SHA256,
    allowLoopback: process.env.ASIMPOSIUM_STAGING_RUNNER_ALLOW_LOOPBACK === "1",
    token,
    reviewerToken,
  });
  process.stdout.write(`${sanitizeRecord(result.record)}\n`);
  process.exit(result.exitCode);
}
