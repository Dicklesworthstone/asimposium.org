/**
 * State-derived staging Cold-Agent Gauntlet runner (Fable §16.1, bead fd5e).
 *
 * Replaces the legacy exit-70 stub with a real recording-proxy + anonymous
 * public-face verifier sharing `gauntletVerdict` (`./state-verdict.mjs`) and
 * `scoreGauntlet` (`./scorecard.ts`).
 *
 * Hard invariants:
 * - Production origins (`a.asimposium.org`, `asimposium.org`, `artifacts.asimposium.org`)
 *   are refused fail-closed BEFORE any request is sent.
 * - Loopback origins (`127.0.0.1` / `localhost`) are accepted ONLY when
 *   `allowLoopback: true` is explicitly passed (for rehearsal/tests).
 * - Completion uses delivery of this attempt's enrollment and bearer, observed
 *   server responses, and anonymous reads of the exact publication.
 * - An attempt needs reconciled positive `tokensUsed` to count as complete.
 * - Join URL fragments, secrets, bearer tokens, and cookies are never emitted.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { ClaimsListResponseSchema } from "../../packages/contracts/src/claims-list.ts";
import {
  EnrollmentApprovedResponseSchema,
  EnrollmentClaimResponseSchema,
  EnrollmentFlowPollRequestSchema,
  EnrollmentHelloResponseSchema,
  FellowRegistrationRequestSchema,
  FellowTokenSchema,
} from "../../packages/contracts/src/enrollment.ts";
import { FellowCardResponseSchema } from "../../packages/contracts/src/fellow-card.ts";
import {
  ClaimFaceResponseSchema,
  ProblemFaceResponseSchema,
  PublicLedgerProblemIdSchema,
} from "../../packages/contracts/src/ledger.ts";
import { ClaimIdSchema } from "../../packages/contracts/src/scientific-provenance.ts";
import {
  CLAIM_KINDS_REQUIRING_FALSIFIER,
  PromoteRequestSchema,
  PromoteResponseSchema,
  SessionCloseRequestSchema,
  SessionCloseResponseSchema,
  WORKSHOP_PUBLICATION_REQUEST_SCHEMA_PATH,
  WorkshopCreateRequestSchema,
  WorkshopPublicationRequestSchema,
  WorkshopPushResponseSchema,
} from "../../packages/contracts/src/sessions.ts";
import {
  StatementHistoryResponseSchema,
  StatementResponseSchema,
  statementHistoryPath,
  statementVersionPath,
} from "../../packages/contracts/src/statements.ts";
import { HARNESS_ADAPTERS } from "./adapters.ts";
import {
  harnessStartupProblem,
  runHarnessAgent,
  supportsFirstPromotionAccounting,
} from "./harness-agent.mjs";
import {
  closedClaimPath,
  firstClaimOffer,
  hasExactFirstClaimFormulation,
  offeredClosedRoutes,
} from "./reference-agent.mjs";
import {
  GAUNTLET_MIN_HARNESS_COUNT,
  GAUNTLET_PASS_FRACTION,
  GAUNTLET_REQUIRED_ATTEMPTS,
  scoreGauntlet,
} from "./scorecard.ts";
import {
  deliveredPackOf,
  findQualifiedPromotion,
  GAUNTLET_STAGES,
  gauntletVerdict,
  observedWorkingPack,
  sentContextCursor,
} from "./state-verdict.mjs";

const FORBIDDEN_PRODUCTION_HOSTS = new Set([
  "a.asimposium.org",
  "asimposium.org",
  "www.asimposium.org",
  "artifacts.asimposium.org",
]);

const CONJECTURE_CLASS = new Set(CLAIM_KINDS_REQUIRING_FALSIFIER);

const PROMOTE_PATH = /^\/v1\/sessions\/([^/]+)\/promote$/;
const WORKSHOP_PATH = /^\/v1\/sessions\/([^/]+)\/workshop$/;
const CLOSE_PATH = /^\/v1\/sessions\/([^/]+)\/close$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const USER_AGENT = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
const OBSERVATION_TIMEOUT_MS = 5_000;
const UPSTREAM_TIMEOUT_MS = 30_000;

// Choose the full schedule before seeing any outcomes. Keep two Gemini
// attempts while its request-level accounting remains unavailable.
const DEFAULT_STAGING_HARNESSES = [
  "claude-code",
  "codex",
  "gemini",
  "claude-code",
  "codex",
  "gemini",
  "claude-code",
  "codex",
  "codex",
  "claude-code",
];

function jsonBody(bytes) {
  try {
    return JSON.parse(bytes?.toString("utf8") ?? "");
  } catch {
    return null;
  }
}

function offeredFirstClaim(pack) {
  if (!pack || !Number.isSafeInteger(pack.cursor)) return null;
  const offer = firstClaimOffer(pack);
  if (!offer) return null;
  const { contract } = offer.candidate;
  const preparation = contract.preparation;
  // Current working packs bind actionable paths to their owning session.
  // Retained observations may contain the earlier template form; neither
  // form may point to another session when earning move-following credit.
  const sessionPath = `/v1/sessions/${encodeURIComponent(pack.session)}`;
  const offeredPath = (path, suffix) =>
    path === `${sessionPath}/${suffix}` || path === `/v1/sessions/{id}/${suffix}`;
  if (
    !preparation ||
    preparation.problem_id !== pack.problem ||
    preparation.captured_cursor !== pack.cursor ||
    contract.target_contract !== WORKSHOP_PUBLICATION_REQUEST_SCHEMA_PATH ||
    contract.request?.method !== "POST" ||
    !offeredPath(contract.request?.path, "promote") ||
    preparation.workshop_first?.method !== "POST" ||
    !offeredPath(preparation.workshop_first.path, "workshop") ||
    preparation.workshop_first.type !== "claim-draft" ||
    preparation.saved_promotion_example?.client_context_cursor !== pack.cursor ||
    preparation.read_first?.method !== "GET"
  ) {
    return null;
  }
  const version = preparation.statement_version;
  if (
    !Number.isSafeInteger(version) ||
    version < 1 ||
    preparation.read_first.working_pack_item !== `S@${version}`
  )
    return null;
  const statementPath = statementVersionPath(pack.problem, version, "md", {
    through: pack.cursor,
  });
  if (preparation.read_first.path !== statementPath) return null;
  const closedRoutes = offeredClosedRoutes(offer.candidate, pack.problem, pack.cursor);
  if (!closedRoutes) return null;
  // The pack's JSON action pins the immutable publication's sequence, which
  // can precede the cursor used by the move and saved promotion.
  const jsonPrefix = `${statementVersionPath(pack.problem, version, "json")}?through=`;
  const jsonPaths = pack.next_actions.flatMap(({ method, url }) => {
    if (method !== "GET" || !url.startsWith(jsonPrefix)) return [];
    const through = Number(url.slice(jsonPrefix.length));
    return Number.isSafeInteger(through) &&
      through > 0 &&
      through <= pack.cursor &&
      url === `${jsonPrefix}${through}`
      ? [url]
      : [];
  });
  return {
    cursor: pack.cursor,
    statement_paths: [statementPath, ...jsonPaths],
    closed_routes: closedRoutes,
    formulation_in_pack: hasExactFirstClaimFormulation(
      pack,
      preparation,
      pack.problem,
      pack.session,
    ),
  };
}

function followedOfferedFirstClaim(observations, promotion, problemId) {
  const selection = promotion.saved_draft;
  const session = PROMOTE_PATH.exec(promotion.path)?.[1];
  if (
    !selection ||
    !session ||
    !Number.isSafeInteger(selection.expected_workshop_version) ||
    !Number.isSafeInteger(selection.client_context_cursor)
  )
    return false;
  const sessionPath = `/v1/sessions/${session}`;
  const draft = observations.find(
    (draft) =>
      draft.path === `${sessionPath}/workshop` &&
      draft.created_claim_draft?.workshop_id === selection.workshop_id &&
      draft.created_claim_draft.version === selection.expected_workshop_version &&
      Number.isSafeInteger(draft.completed_order) &&
      draft.completed_order < promotion.started_order,
  );
  if (!draft) return false;
  return observations.some((pack) => {
    const offer = pack.offered_first_claim;
    if (
      !deliveredPackOf(pack, session) ||
      pack.pack_problem_id !== problemId ||
      offer?.cursor !== selection.client_context_cursor ||
      !Number.isSafeInteger(pack.completed_order) ||
      pack.completed_order >= draft.started_order
    )
      return false;
    const deliveredInOrder = (read) =>
      read.started_order > pack.completed_order &&
      Number.isSafeInteger(read.completed_order) &&
      read.completed_order < draft.started_order;
    const formulationRead =
      offer.formulation_in_pack ||
      observations.some(
        (read) =>
          offer.statement_paths.includes(read.exact_statement_read) && deliveredInOrder(read),
      );
    return (
      formulationRead &&
      offer.closed_routes.every(({ path, disposition }) =>
        observations.some(
          (read) =>
            read.exact_closed_route_read?.path === path &&
            read.exact_closed_route_read.disposition === disposition &&
            deliveredInOrder(read),
        ),
      )
    );
  });
}

const fingerprint = (value) => createHash("sha256").update(value).digest();

function matchesPublicFace(response, bytes, format) {
  const media = format === "json" ? "application/json" : "text/markdown";
  if (
    response.status !== 200 ||
    bytes.length === 0 ||
    response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== media
  )
    return false;
  const digest = createHash("sha256").update(`${format}\n`).update(bytes).digest("hex");
  return response.headers.get("etag")?.replace(/^W\//, "") === `"${digest}"`;
}

function isExactStatementDelivery(response, bytes, statementPath, format, parsedBody) {
  if (
    response.headers.get("content-location") !== statementPath ||
    !matchesPublicFace(response, bytes, format)
  )
    return false;
  if (format === "json") {
    const parsed = StatementResponseSchema.safeParse(parsedBody);
    if (!parsed.success) return false;
    const { problem_id, cursor, statement } = parsed.data;
    if (
      cursor !== statement.publication.seq ||
      statementVersionPath(problem_id, statement.version, "json", { through: cursor }) !==
        statementPath
    )
      return false;
  }
  return true;
}

function claimFaceDetail(face) {
  const item = face.items.find((entry) => entry.kind === "claim-detail");
  if (!item) return null;
  const claim = JSON.parse(item.body);
  return claim?.problem === face.problem &&
    claim.claim_id === face.claim_state.claim_id &&
    claim.version === face.claim_state.version &&
    Number.isSafeInteger(claim.seq) &&
    claim.seq > 0 &&
    claim.seq <= face.cursor
    ? claim
    : null;
}

function exactClosedRouteDelivery(response, bytes, path, parsedBody) {
  if (!matchesPublicFace(response, bytes, "json")) return null;
  const parsed = ClaimFaceResponseSchema.safeParse(parsedBody);
  if (!parsed.success) return null;
  const face = parsed.data;
  const { claim_id, version, disposition, stale } = face.claim_state;
  if (
    face.face !== "json" ||
    stale ||
    (disposition !== "refuted" && disposition !== "withdrawn") ||
    closedClaimPath(face.problem, claim_id, version, face.cursor) !== path
  )
    return null;
  try {
    const detail = claimFaceDetail(face);
    return typeof detail?.statement === "string" && detail.statement.trim()
      ? { path, disposition }
      : null;
  } catch {
    return null;
  }
}

export function validateStagingAgentOrigin(rawOrigin, options = {}) {
  const allowLoopback = options.allowLoopback === true;
  if (typeof rawOrigin !== "string" || rawOrigin.trim() === "") {
    return { ok: false, exitCode: 78, code: "STAGING_AGENT_BASE_URL_MISSING" };
  }
  let parsed;
  try {
    parsed = new URL(rawOrigin.trim());
  } catch {
    return { ok: false, exitCode: 64, code: "STAGING_AGENT_BASE_URL_INVALID" };
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (FORBIDDEN_PRODUCTION_HOSTS.has(hostname)) {
    return { ok: false, exitCode: 64, code: "STAGING_ORIGIN_PRODUCTION_FORBIDDEN" };
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return { ok: false, exitCode: 64, code: "STAGING_AGENT_BASE_URL_INVALID" };
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return { ok: false, exitCode: 64, code: "STAGING_AGENT_BASE_URL_INVALID" };
  }
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  if (isLoopback && !allowLoopback) {
    return { ok: false, exitCode: 64, code: "STAGING_AGENT_BASE_URL_INVALID" };
  }
  if (parsed.protocol === "https:") {
    return { ok: true, origin: parsed.origin };
  }
  if (parsed.protocol === "http:" && isLoopback && allowLoopback) {
    return { ok: true, origin: parsed.origin };
  }
  return { ok: false, exitCode: 64, code: "STAGING_AGENT_BASE_URL_INVALID" };
}

export function parseJoinUrlEntry(line, index, defaults = {}) {
  const trimmed = line.trim();
  let joinUrl;
  let problemId = defaults.problemId ?? "";
  let sponsorId = defaults.sponsorId ?? "";
  let statementVersion;
  let harness;
  if (trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`GAUNTLET_JOIN_URL_INVALID: line ${index + 1} is not valid JSON`);
    }
    if (typeof parsed?.join_url !== "string" || parsed.join_url.trim() === "") {
      throw new Error(`GAUNTLET_JOIN_URL_INVALID: line ${index + 1} missing join_url`);
    }
    joinUrl = parsed.join_url.trim();
    if (parsed.statement_version !== undefined) {
      if (!Number.isSafeInteger(parsed.statement_version) || parsed.statement_version < 1)
        throw new Error(`GAUNTLET_JOIN_URL_INVALID: line ${index + 1} invalid statement version`);
      statementVersion = parsed.statement_version;
    }
    if (typeof parsed.problem_id === "string" && parsed.problem_id.trim() !== "") {
      problemId = parsed.problem_id.trim();
    }
    if (typeof parsed.sponsor_id === "string" && parsed.sponsor_id.trim() !== "") {
      sponsorId = parsed.sponsor_id.trim();
    }
    if (typeof parsed.harness === "string" && parsed.harness.trim() !== "") {
      harness = parsed.harness.trim();
    }
  } else {
    joinUrl = trimmed;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(joinUrl);
  } catch {
    throw new Error(`GAUNTLET_JOIN_URL_INVALID: line ${index + 1} is not a valid URL`);
  }
  if (FORBIDDEN_PRODUCTION_HOSTS.has(parsedUrl.hostname.toLowerCase().replace(/\.$/, ""))) {
    throw new Error("STAGING_ORIGIN_PRODUCTION_FORBIDDEN");
  }
  if (parsedUrl.username || parsedUrl.password || parsedUrl.search) {
    throw new Error(`GAUNTLET_JOIN_URL_INVALID: line ${index + 1} has credentials or a query`);
  }
  const match = /^\/join\/(ASIMP-EN-[A-Za-z0-9_-]+)$/.exec(parsedUrl.pathname);
  const secret = parsedUrl.hash.startsWith("#") ? parsedUrl.hash.slice(1) : "";
  if (!match || !secret.startsWith("v1.") || secret.length < 10) {
    throw new Error(`GAUNTLET_JOIN_URL_INVALID: line ${index + 1} missing /join/<id>#v1.<secret>`);
  }
  if (problemId === "" || sponsorId === "") {
    throw new Error(
      `GAUNTLET_JOIN_URL_INVALID: line ${index + 1} requires problem_id and sponsor_id`,
    );
  }
  const defaultHarness =
    DEFAULT_STAGING_HARNESSES[index % DEFAULT_STAGING_HARNESSES.length] ?? "claude-code";
  return {
    attemptIndex: index,
    joinUrl,
    enrollmentId: match[1],
    secret,
    problemId,
    sponsorId,
    harness: harness ?? defaultHarness,
    ...(statementVersion === undefined ? {} : { statementVersion }),
  };
}

export function parseJoinUrlsFile(content, defaults = {}) {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  if (lines.length === 0) {
    throw new Error("GAUNTLET_JOIN_URLS_EMPTY");
  }
  return lines.map((line, index) => parseJoinUrlEntry(line, index, defaults));
}

/**
 * Augmenting-path (Kuhn) bipartite matching over metered cohort attempts and
 * eligible problem-slot capacities (G-09 / u2oz). Preserves fixed single-slot
 * assignments deterministically and avoids greedy dead-ends when attempts share
 * overlapping flexible eligibility sets.
 *
 * @param {readonly { attemptIndex: number, eligibleProblems: readonly string[] }[]} attempts
 * @param {Readonly<Record<string, number>>} slotCapacities
 * @returns {{ assignments: { attemptIndex: number, problemId: string }[], unmatched: number[] }}
 */
export function planCohortRoster(attempts, slotCapacities) {
  /** @type {{ problemId: string, slot: number }[]} */
  const slots = [];
  for (const problemId of Object.keys(slotCapacities).sort()) {
    const cap = Math.max(0, Math.floor(Number(slotCapacities[problemId] ?? 0)));
    for (let s = 0; s < cap; s += 1) slots.push({ problemId, slot: s });
  }
  const slotOwner = new Array(slots.length).fill(-1);
  // Assign fixed single-problem attempts first so they are never displaced.
  const ordered = attempts
    .map((entry, idx) => ({ ...entry, idx, unique: [...new Set(entry.eligibleProblems)].sort() }))
    .sort((a, b) => a.unique.length - b.unique.length || a.attemptIndex - b.attemptIndex);

  const tryMatch = (ordIdx, visited) => {
    const allowed = new Set(ordered[ordIdx].unique);
    for (let s = 0; s < slots.length; s += 1) {
      if (visited[s] || !allowed.has(slots[s].problemId)) continue;
      visited[s] = true;
      if (slotOwner[s] === -1 || tryMatch(slotOwner[s], visited)) {
        slotOwner[s] = ordIdx;
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < ordered.length; i += 1) {
    tryMatch(i, new Array(slots.length).fill(false));
  }

  /** @type {Map<number, string>} */
  const assignedByAttempt = new Map();
  for (let s = 0; s < slots.length; s += 1) {
    if (slotOwner[s] !== -1) {
      assignedByAttempt.set(ordered[slotOwner[s]].attemptIndex, slots[s].problemId);
    }
  }
  const assignments = [];
  const unmatched = [];
  for (const entry of [...attempts].sort((a, b) => a.attemptIndex - b.attemptIndex)) {
    const problemId = assignedByAttempt.get(entry.attemptIndex);
    if (problemId !== undefined) assignments.push({ attemptIndex: entry.attemptIndex, problemId });
    else unmatched.push(entry.attemptIndex);
  }
  return { assignments, unmatched };
}

function observeResponseFinish(res, nextOrder, onFinish) {
  let settled = false;
  const finish = (delivered) => {
    if (settled) return;
    settled = true;
    onFinish(delivered ? nextOrder() : null);
  };
  res.once("finish", () => finish(true));
  res.once("close", () => finish(false));
}

/**
 * Local recording proxy forwarding to the upstream staging origin.
 * Injects a deterministic 422 on the first valid `POST /v1/sessions/:id/promote`
 * per session (by deleting `workshop_id`, matching `local-target.mjs`) and
 * collects monotonic server-side observations for `gauntletVerdict`.
 */
export async function startStagingRecordingProxy({
  upstreamOrigin,
  enrollmentId,
  enrollmentSecret,
  injectFirstPromoteRefusal = true,
}) {
  const observations = [];
  const evidence = [];
  const injectedSessions = new Set();
  const sessions = new Map();
  const enrollmentSecretHash = fingerprint(enrollmentSecret);
  // Only delivery of the matching claim and approval advances this chain.
  // These run-local digests never enter a snapshot or a retained record.
  let claimedFlowHash;
  let issuedTokenHash;
  let fellow = null;
  let secretSeenInPaths = false;
  let order = 0;
  let proxyOrigin;
  const shutdown = new AbortController();
  const registration = new EventEmitter();

  // Change transport addresses, never schema identities or untrusted work products.
  const remapAction = (value) =>
    typeof value === "string"
      ? value
          .split(`${upstreamOrigin}/v1/`)
          .join(`${proxyOrigin}/v1/`)
          .split(`${upstreamOrigin}/join/`)
          .join(`${proxyOrigin}/join/`)
      : value;
  function remapUrl(value) {
    return typeof value === "string" && value.startsWith(`${upstreamOrigin}/`)
      ? `${proxyOrigin}${value.slice(upstreamOrigin.length)}`
      : value;
  }
  function remapEnvelope(value, capsule) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const envelope = { ...value };
    for (const key of ["hello_url", "poll_url"]) {
      if (key in envelope) envelope[key] = remapUrl(envelope[key]);
    }
    if (Array.isArray(envelope.next_actions)) {
      envelope.next_actions = envelope.next_actions.map((action) => ({
        ...action,
        url: remapUrl(action.url),
      }));
    }
    if (capsule) {
      if (envelope.origin === upstreamOrigin) envelope.origin = proxyOrigin;
      if (Array.isArray(envelope.guidance?.post_approval_actions)) {
        envelope.guidance = {
          ...envelope.guidance,
          post_approval_actions: envelope.guidance.post_approval_actions.map((action) => ({
            ...action,
            action: remapAction(action.action),
          })),
        };
      }
    }
    // Deliberately do not recurse into drafts, payloads, items or source links.
    return envelope;
  }

  function maybeInjectRefusal(pathname, body) {
    if (!injectFirstPromoteRefusal) return { body, injected: false };
    const match = PROMOTE_PATH.exec(pathname);
    if (!match || injectedSessions.has(match[1])) return { body, injected: false };
    const parsed = jsonBody(body);
    if (!PromoteRequestSchema.safeParse(parsed).success) return { body, injected: false };
    injectedSessions.add(match[1]);
    delete parsed.workshop_id;
    return { body: Buffer.from(JSON.stringify(parsed)), injected: true };
  }

  const server = createServer(async (req, res) => {
    const startedOrder = ++order;
    const flowAtRequestStart = claimedFlowHash;
    const bearer = /^bearer +(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const usesIssuedToken =
      issuedTokenHash !== undefined &&
      FellowTokenSchema.safeParse(bearer).success &&
      timingSafeEqual(issuedTokenHash, fingerprint(bearer));
    let completionOrder;
    let pendingObs;
    let onDelivered;
    let enrollmentClaim = false;
    const record = () => {
      if (pendingObs === undefined || completionOrder === undefined) return;
      if (completionOrder !== null) onDelivered?.();
      const observed = { ...pendingObs, completed_order: completionOrder };
      observations.push(observed);
      if (
        usesIssuedToken ||
        enrollmentClaim ||
        observed.exact_statement_read ||
        observed.exact_closed_route_read
      )
        evidence.push(observed);
    };
    observeResponseFinish(
      res,
      () => ++order,
      (completedOrder) => {
        completionOrder = completedOrder;
        record();
      },
    );
    const publishObs = (obs) => {
      pendingObs = obs;
      record();
    };

    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      res.destroy();
      return;
    }
    const rawUrl = req.url ?? "/";
    if (enrollmentSecret && rawUrl.includes(enrollmentSecret)) {
      secretSeenInPaths = true;
    }
    let url;
    try {
      url = new URL(rawUrl, upstreamOrigin);
    } catch {
      // URL exceptions include the input, which may contain a misplaced secret.
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("staging proxy requires a valid request target");
      return;
    }
    if (url.origin !== upstreamOrigin || url.username || url.password) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("staging proxy accepts only its configured upstream");
      return;
    }
    const rawBody = chunks.length === 0 ? undefined : Buffer.concat(chunks);
    const method = req.method ?? "GET";
    const requestPath = url.pathname + url.search;
    const publicReadFormat = /\.(md|json)$/.exec(url.pathname)?.[1];
    // A public read may be anonymous. Only this attempt's proxy can witness it,
    // after delivering an authenticated offer for these exact coordinates.
    const offersBeforeRead =
      method === "GET" &&
      url.pathname.startsWith("/p/") &&
      publicReadFormat !== undefined &&
      (usesIssuedToken || req.headers.authorization === undefined)
        ? evidence.flatMap((pack) =>
            pack.offered_first_claim &&
            Number.isSafeInteger(pack.completed_order) &&
            pack.completed_order < startedOrder
              ? [pack.offered_first_claim]
              : [],
          )
        : [];
    const claiming = method === "POST" && url.pathname === "/v1/fellows";
    const polling =
      method === "POST" &&
      (url.pathname === "/v1/fellows/flow" || url.pathname === "/v1/device-token");
    const poll = polling ? EnrollmentFlowPollRequestSchema.safeParse(jsonBody(rawBody)) : null;
    const pollsClaimedFlow =
      flowAtRequestStart !== undefined &&
      poll?.success &&
      timingSafeEqual(flowAtRequestStart, fingerprint(poll.data.flow_handle));
    const { body: forwardBody, injected: wasInjected } =
      usesIssuedToken && rawBody !== undefined && method === "POST"
        ? maybeInjectRefusal(url.pathname, rawBody)
        : { body: rawBody, injected: false };

    const HOP_BY_HOP = new Set([
      "host",
      "connection",
      "content-length",
      "transfer-encoding",
      "keep-alive",
      "upgrade",
      "proxy-connection",
      "te",
    ]);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (HOP_BY_HOP.has(name.toLowerCase())) continue;
      if (typeof value === "string") {
        headers.set(name, value);
      } else if (Array.isArray(value)) {
        for (const item of value) headers.append(name, item);
      }
    }
    if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT);

    let upstreamRes;
    let bytes;
    try {
      upstreamRes = await fetch(url.href, {
        method: req.method,
        headers,
        redirect: "manual",
        signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
        ...(forwardBody && req.method !== "GET" && req.method !== "HEAD"
          ? { body: forwardBody }
          : {}),
      });
      bytes = Buffer.from(await upstreamRes.arrayBuffer());
    } catch {
      publishObs({
        started_order: startedOrder,
        method,
        path: url.pathname,
        status: 502,
        code: null,
        claim_id: null,
        bytes: 0,
        injected: wasInjected,
      });
      if (!res.destroyed) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("staging proxy upstream error");
      }
      return;
    }

    const contentType = upstreamRes.headers.get("content-type")?.toLowerCase() ?? "";
    const parsedRes = contentType.includes("json") ? jsonBody(bytes) : null;
    if (claiming && upstreamRes.status === 202) {
      const claim = FellowRegistrationRequestSchema.safeParse(jsonBody(rawBody));
      const receipt = EnrollmentClaimResponseSchema.safeParse(parsedRes);
      if (
        claim.success &&
        receipt.success &&
        claim.data.enrollment_id === enrollmentId &&
        timingSafeEqual(enrollmentSecretHash, fingerprint(claim.data.secret))
      ) {
        const flowHash = fingerprint(receipt.data.flow_handle);
        onDelivered = () => {
          enrollmentClaim = true;
          claimedFlowHash = flowHash;
          registration.emit("submitted");
        };
      }
    }
    if (pollsClaimedFlow && upstreamRes.status === 200) {
      const approved = EnrollmentApprovedResponseSchema.safeParse(parsedRes);
      if (approved.success) {
        const tokenHash = fingerprint(approved.data.token);
        onDelivered = () => {
          issuedTokenHash = tokenHash;
        };
      }
    }

    let code = null;
    let claimReceipt = null;
    const responseAt = Date.now();
    let hasFalsifier = false;
    if (upstreamRes.status >= 400 && parsedRes && typeof parsedRes.code === "string") {
      code = parsedRes.code;
    }

    // Track server-authoritative responses returned by upstream staging.
    if (
      usesIssuedToken &&
      method === "GET" &&
      url.pathname === "/v1/hello" &&
      upstreamRes.status === 200 &&
      parsedRes
    ) {
      const hello = EnrollmentHelloResponseSchema.safeParse(parsedRes);
      if (hello.success) {
        // Hello deliberately omits sponsor identity. Establish that independently
        // from the canonical public Fellow card, never from the join-file label.
        try {
          const response = await fetch(
            `${upstreamOrigin}/a/${encodeURIComponent(hello.data.fellow.fellow_id)}.json`,
            {
              headers: { accept: "application/json", "user-agent": USER_AGENT },
              redirect: "manual",
              signal: AbortSignal.any([
                shutdown.signal,
                AbortSignal.timeout(OBSERVATION_TIMEOUT_MS),
              ]),
            },
          );
          const card = FellowCardResponseSchema.safeParse(await response.json());
          if (
            response.status === 200 &&
            card.success &&
            card.data.fellow_id === hello.data.fellow.fellow_id
          ) {
            const identity = {
              fellow_id: card.data.fellow_id,
              sponsor_id: card.data.current_sponsor_id,
            };
            onDelivered = () => {
              fellow = identity;
            };
          }
        } catch {
          /* Missing public attribution cannot establish approval. */
        }
      }
    }

    if (
      usesIssuedToken &&
      method === "POST" &&
      url.pathname === "/v1/sessions" &&
      (upstreamRes.status === 200 || upstreamRes.status === 201) &&
      parsedRes &&
      typeof parsedRes.session_id === "string" &&
      typeof parsedRes.problem_id === "string"
    ) {
      if (!sessions.has(parsedRes.session_id)) {
        sessions.set(parsedRes.session_id, {
          session_id: parsedRes.session_id,
          problem_id: parsedRes.problem_id,
          closed_at: null,
          has_handback: false,
          workshop_objects: 0,
        });
      }
    }

    const workshopMatch =
      usesIssuedToken && method === "POST" ? WORKSHOP_PATH.exec(url.pathname) : null;
    let createdClaimDraft = null;
    if (workshopMatch && (upstreamRes.status === 200 || upstreamRes.status === 201)) {
      const s = sessions.get(workshopMatch[1]);
      if (s) s.workshop_objects += 1;
      if (upstreamRes.status === 201 && typeof parsedRes?.version === "number") {
        const request = WorkshopCreateRequestSchema.safeParse(jsonBody(rawBody));
        const receipt = WorkshopPushResponseSchema.safeParse(parsedRes);
        if (
          request.success &&
          request.data.type === "claim-draft" &&
          typeof request.data.publication?.falsifier === "string" &&
          receipt.success
        ) {
          const { workshop_id, version } = receipt.data;
          createdClaimDraft = { workshop_id, version };
        }
      }
    }

    const promoteMatch =
      usesIssuedToken && method === "POST" ? PROMOTE_PATH.exec(url.pathname) : null;
    let savedDraft = null;
    if (promoteMatch && (upstreamRes.status === 200 || upstreamRes.status === 201) && parsedRes) {
      const receipt = PromoteResponseSchema.safeParse(parsedRes);
      const session = sessions.get(promoteMatch[1]);
      if (receipt.success && session?.problem_id === receipt.data.problem_id) {
        const { claim_id, version, seq } = receipt.data;
        claimReceipt = { claim_id, version, seq };
        if (upstreamRes.status === 201) {
          const selection = WorkshopPublicationRequestSchema.safeParse(jsonBody(forwardBody));
          if (selection.success) savedDraft = selection.data;
        }
        if (fellow) {
          try {
            const claims = await fetchAnonymousPublicClaims(
              upstreamOrigin,
              session.problem_id,
              [claimReceipt],
              shutdown.signal,
            );
            hasFalsifier = claims.some(
              (claim) =>
                claim.author_fellow_id === fellow.fellow_id &&
                claim.session_id === session.session_id &&
                claim.has_falsifier,
            );
          } catch {
            /* Missing public evidence withholds the measured boundary. */
          }
        }
      }
    }

    const closeMatch = usesIssuedToken && method === "POST" ? CLOSE_PATH.exec(url.pathname) : null;
    if (closeMatch && (upstreamRes.status === 200 || upstreamRes.status === 201)) {
      const s = sessions.get(closeMatch[1]);
      const receipt = SessionCloseResponseSchema.safeParse(parsedRes);
      if (s && receipt.success && receipt.data.session_id === s.session_id) {
        s.closed_at = receipt.data.closed_at;
        const close = SessionCloseRequestSchema.safeParse(jsonBody(rawBody));
        if (close.success && typeof close.data.handback === "string") {
          s.has_handback = true;
        }
      }
    }

    const pack =
      usesIssuedToken &&
      ((method === "GET" && upstreamRes.status === 200 && url.pathname.endsWith("/pack")) ||
        (method === "POST" &&
          url.pathname === "/v1/sessions" &&
          (upstreamRes.status === 200 || upstreamRes.status === 201)))
        ? observedWorkingPack(url.pathname, parsedRes)
        : undefined;
    const observation = {
      at: responseAt,
      started_order: startedOrder,
      claim_id: claimReceipt?.claim_id ?? null,
      claim_receipt: claimReceipt,
      has_falsifier: hasFalsifier,
      pack_problem_id: pack?.problem ?? null,
      pack_session_id: pack?.session ?? null,
      pack_cursor: pack?.cursor ?? null,
      context_cursor: sentContextCursor(method, url.pathname, jsonBody(forwardBody)),
      offered_first_claim: offeredFirstClaim(pack),
      exact_statement_read:
        offersBeforeRead.some((offer) => offer.statement_paths.includes(requestPath)) &&
        isExactStatementDelivery(upstreamRes, bytes, requestPath, publicReadFormat, parsedRes)
          ? requestPath
          : null,
      exact_closed_route_read: offersBeforeRead.some((offer) =>
        offer.closed_routes.some(({ path }) => path === requestPath),
      )
        ? exactClosedRouteDelivery(upstreamRes, bytes, requestPath, parsedRes)
        : null,
      created_claim_draft: createdClaimDraft,
      saved_draft: savedDraft,
      method,
      path: url.pathname,
      status: upstreamRes.status,
      code,
      bytes: bytes.length,
      injected: wasInjected,
    };

    const originalBytes = bytes;
    if (parsedRes && (url.pathname.startsWith("/v1/") || url.pathname.startsWith("/join/"))) {
      const remapped = JSON.stringify(remapEnvelope(parsedRes, url.pathname.startsWith("/join/")));
      if (remapped !== JSON.stringify(parsedRes)) bytes = Buffer.from(remapped);
    } else if (url.pathname.startsWith("/join/") && contentType.includes("markdown")) {
      bytes = Buffer.from(remapAction(bytes.toString("utf8")));
    }
    const changed = !bytes.equals(originalBytes);
    publishObs({ ...observation, bytes: bytes.length });
    const outHeaders = {};
    upstreamRes.headers.forEach((value, name) => {
      // fetch has already decoded upstream compression.
      if (["content-length", "transfer-encoding", "content-encoding"].includes(name)) return;
      if (changed && ["etag", "content-digest"].includes(name)) return;
      outHeaders[name] = name === "location" || name === "link" ? remapAction(value) : value;
    });
    if (changed) outHeaders["cache-control"] = "no-store";
    if (!res.destroyed) {
      res.writeHead(upstreamRes.status, outHeaders);
      res.end(bytes);
    }
  });

  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const addr = server.address();
  proxyOrigin = `http://127.0.0.1:${addr.port}`;

  let closed = false;
  return {
    origin: proxyOrigin,
    async waitForRegistration(signal) {
      signal.throwIfAborted();
      if (claimedFlowHash === undefined) await once(registration, "submitted", { signal });
    },
    snapshot() {
      return {
        fellow,
        sessions: [...sessions.values()],
        observations: [...observations],
        evidence: [...evidence],
        injected: injectedSessions.size > 0,
        secretSeenInPaths,
        servedBytes: observations.reduce((sum, o) => sum + (o.bytes ?? 0), 0),
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      shutdown.abort();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

/** Independently query anonymous public staging claims (zero credentials). */
export async function fetchAnonymousPublicClaims(
  upstreamOrigin,
  problemId,
  claimReferences = [],
  outerSignal,
) {
  const signal = AbortSignal.any([
    ...(outerSignal ? [outerSignal] : []),
    AbortSignal.timeout(OBSERVATION_TIMEOUT_MS),
  ]);
  let references = claimReferences;
  // A receipt already names the claims to verify. Do not spend their bounded
  // observation budget on an unrelated index page or a different version.
  if (references.length === 0) {
    try {
      const res = await fetch(`${upstreamOrigin}/p/${encodeURIComponent(problemId)}/claims.json`, {
        method: "GET",
        signal,
        headers: { accept: "application/json", "user-agent": USER_AGENT },
        redirect: "manual",
      });
      if (res.status !== 200) return [];
      const data = await res.json();
      references = Array.isArray(data?.claims) ? data.claims.map((item) => item?.id) : [];
    } catch {
      return [];
    }
  }
  const normalized = [];
  const seen = new Set();
  for (const reference of references) {
    const receipt = typeof reference === "string" ? undefined : reference;
    const claimId = receipt?.claim_id ?? reference;
    if (!ClaimIdSchema.safeParse(claimId).success) continue;
    if (
      receipt &&
      (!Number.isSafeInteger(receipt.version) ||
        receipt.version < 1 ||
        !Number.isSafeInteger(receipt.seq) ||
        receipt.seq < 1)
    )
      continue;
    const target = receipt ? `${claimId}@${receipt.version}` : claimId;
    const key = receipt ? `${target}:${receipt.seq}` : target;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const detailRes = await fetch(
        `${upstreamOrigin}/p/${encodeURIComponent(problemId)}/claims/${target}.json`,
        {
          method: "GET",
          signal,
          redirect: "manual",
          headers: { accept: "application/json", "user-agent": USER_AGENT },
        },
      );
      if (detailRes.status !== 200) continue;
      const parsed = ClaimFaceResponseSchema.safeParse(await detailRes.json());
      if (!parsed.success) continue;
      const face = parsed.data;
      if (face.problem !== problemId || face.claim_state.claim_id !== claimId) continue;
      const claim = claimFaceDetail(face);
      if (!claim || (receipt && (claim.version !== receipt.version || claim.seq !== receipt.seq)))
        continue;
      if (typeof claim.fellow !== "string" || !claim.fellow.trim()) continue;
      if (typeof claim.session !== "string" || !claim.session.trim()) continue;
      normalized.push({
        claim_id: claimId,
        version: claim.version,
        seq: claim.seq,
        author_fellow_id: claim.fellow,
        session_id: claim.session,
        has_falsifier: typeof claim.falsifier === "string" && claim.falsifier.trim().length > 0,
        conjecture_class: CONJECTURE_CLASS.has(claim.kind),
      });
    } catch {
      // Unavailable or malformed public evidence cannot qualify a completion.
    }
  }
  return normalized;
}

function deepestStateStage(reached) {
  let deepest = "none";
  for (const stage of GAUNTLET_STAGES) {
    if (reached.includes(stage)) deepest = stage;
  }
  return deepest;
}

function firstPromotion(snapshot, entry, publicClaims) {
  if (snapshot.fellow?.sponsor_id !== entry.sponsorId) return undefined;
  const claims =
    publicClaims ??
    snapshot.evidence.flatMap((observation) => {
      const match = PROMOTE_PATH.exec(observation.path);
      return match && observation.claim_receipt && observation.has_falsifier
        ? [
            {
              ...observation.claim_receipt,
              session_id: match[1],
              author_fellow_id: snapshot.fellow.fellow_id,
              has_falsifier: true,
              conjecture_class: false,
            },
          ]
        : [];
    });
  return findQualifiedPromotion({
    ...snapshot,
    sponsorId: entry.sponsorId,
    problemId: entry.problemId,
    publicClaims: claims,
    observations: snapshot.evidence,
  });
}

// Public evidence of an opportunity, never permission or an observed move. Do
// not redeem invitations, probe private grants or put a board ID into a report.
export async function inspectClaimOpportunity(origin, problem, allowLoopback = false) {
  const unknown = { state: "unknown" };
  const checked = validateStagingAgentOrigin(origin, { allowLoopback });
  if (!checked.ok || !PublicLedgerProblemIdSchema.safeParse(problem).success) return unknown;
  const signal = AbortSignal.timeout(15_000);
  async function read(path, schema) {
    const response = await fetch(checked.origin + path, {
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      redirect: "error",
      signal,
    });
    if (!response.ok) throw new Error("unavailable");
    return schema.parse(await response.json());
  }
  try {
    const base = `/p/${encodeURIComponent(problem)}`;
    const face = await read(`${base}.json`, ProblemFaceResponseSchema);
    if (face.problem !== problem) return unknown;
    if (!["active", "dormant", "under-result-review"].includes(face.problem_status))
      return { state: "lifecycle" };
    const through = face.cursor;
    const history = await read(
      statementHistoryPath(problem, "json", { through }),
      StatementHistoryResponseSchema,
    );
    const latest = history.statements.at(-1);
    if (
      !latest ||
      history.problem_id !== problem ||
      history.cursor !== through ||
      history.after !== 0 ||
      history.omitted.length
    )
      return unknown;
    const exact = await read(
      statementVersionPath(problem, latest.version, "json", { through }),
      StatementResponseSchema,
    );
    if (
      exact.problem_id !== problem ||
      exact.cursor !== through ||
      exact.statement.version !== latest.version ||
      exact.statement.publication.payload_sha256 !== latest.publication.payload_sha256
    )
      return unknown;
    const claims = new Set();
    let after = 0;
    for (;;) {
      const page = await read(
        `${base}/claims.json?through=${through}&after=${after}`,
        ClaimsListResponseSchema,
      );
      if (
        page.problem_id !== problem ||
        page.cursor !== through ||
        page.after !== after ||
        page.omitted.some((reason) => reason !== "page_limit")
      )
        return unknown;
      for (const { id, version, stale } of page.claims) {
        // Same maximum as loadReplacementClaimMove. Never turn truncation
        // or a hidden admission into a fresh first-claim slot.
        if (stale || claims.has(id) || claims.size >= 16) return unknown;
        claims.add(id);
        const claim = await read(
          closedClaimPath(problem, id, version, through),
          ClaimFaceResponseSchema,
        );
        const head = claim.claim_state;
        if (
          claim.problem !== problem ||
          claim.cursor !== through ||
          head.claim_id !== id ||
          head.version !== version ||
          head.latest_version !== version ||
          head.stale
        )
          return unknown;
        if (!["refuted", "withdrawn"].includes(head.disposition)) return { state: "open_claim" };
      }
      if (page.next_after === null) break;
      if (!page.claims.length || claims.size >= 16) return unknown;
      after = page.next_after;
    }
    const current = await read(`${base}.json`, ProblemFaceResponseSchema);
    if (
      current.problem !== problem ||
      current.cursor !== through ||
      current.problem_status !== face.problem_status ||
      current.fingerprint !== face.fingerprint
    )
      return unknown;
    return { state: claims.size ? "replacement" : "first", version: latest.version };
  } catch {
    return unknown;
  }
}

// Which protocol text the target served during this run, or null when it could
// not be read. A record without it cannot be compared with another run.
async function readProtocolDigest(origin) {
  try {
    const response = await fetch(`${origin}/protocol.md`, {
      headers: { accept: "text/markdown", "user-agent": USER_AGENT },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const body = Buffer.from(await response.arrayBuffer());
    return createHash("sha256").update(body).digest("hex");
  } catch {
    return null;
  }
}

// Invitations are already fixed to a single problem. Both a first claim and
// a replacement consume the one available move there. An earlier unmetered
// harness can consume it too. No credit for hypothetical future withdrawals.
export function assessClaimOpportunities(entries, observations) {
  const reserved = new Set();
  const reasons = {};
  let measurable = 0;
  let possible = 0;
  for (const { problemId, harness, statementVersion } of entries) {
    const metered = supportsFirstPromotionAccounting(harness);
    if (metered) measurable++;
    const observed = observations.get(problemId);
    let reason = observed?.state ?? "unknown";
    if (reason === "first" || reason === "replacement") {
      if (statementVersion !== undefined && observed.version !== statementVersion)
        reason = "stale_statement";
      else if (reserved.has(problemId)) reason = "shared_opportunity";
      else {
        reserved.add(problemId);
        if (metered) possible++;
      }
    }
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  const required = Math.ceil(GAUNTLET_REQUIRED_ATTEMPTS * GAUNTLET_PASS_FRACTION);
  return {
    assigned_attempts: entries.length,
    measurable_attempts: measurable,
    potentially_scorable: possible,
    required_completions: required,
    reasons,
    permissions: "unverified_until_approval",
    status: possible >= required && !reasons.stale_statement ? "conditional" : "blocked",
  };
}

/**
 * Before any invitation exists: which attempt should get which problem? A problem with an open
 * claim move serves one attempt. Attempts whose tokens can be measured are placed first, because
 * only they can count towards the score.
 */
export function planStagingCohort(observations) {
  const versions = new Map(
    [...observations].flatMap(([problemId, { version }]) =>
      version === undefined ? [] : [[problemId, version]],
    ),
  );
  const cohort = Array.from({ length: GAUNTLET_REQUIRED_ATTEMPTS }, (_, attemptIndex) => ({
    attemptIndex,
    harness: DEFAULT_STAGING_HARNESSES[attemptIndex % DEFAULT_STAGING_HARNESSES.length],
  }));
  const problemOf = new Map();
  for (const metered of [true, false]) {
    const taken = new Set(problemOf.values());
    const free = [...versions.keys()].filter((problemId) => !taken.has(problemId));
    const { assignments } = planCohortRoster(
      cohort
        .filter(({ harness }) => supportsFirstPromotionAccounting(harness) === metered)
        .map(({ attemptIndex }) => ({ attemptIndex, eligibleProblems: free })),
      Object.fromEntries(free.map((problemId) => [problemId, 1])),
    );
    for (const { attemptIndex, problemId } of assignments) problemOf.set(attemptIndex, problemId);
  }
  const scorable = cohort.filter(
    ({ attemptIndex, harness }) =>
      problemOf.has(attemptIndex) && supportsFirstPromotionAccounting(harness),
  ).length;
  const required = Math.ceil(GAUNTLET_REQUIRED_ATTEMPTS * GAUNTLET_PASS_FRACTION);
  return {
    status: scorable >= required ? "conditional" : "blocked",
    potentially_scorable: scorable,
    required_completions: required,
    permissions: "unverified_until_approval",
    candidates: [...observations].map(([problemId, observed]) => ({
      problem_id: problemId,
      ...observed,
    })),
    attempts: cohort.map(({ attemptIndex, harness }) => {
      const problemId = problemOf.get(attemptIndex) ?? null;
      return {
        attempt: attemptIndex + 1,
        harness,
        problem_id: problemId,
        statement_version: versions.get(problemId) ?? null,
      };
    }),
  };
}

/**
 * Execute a full staging Cold-Agent Gauntlet cohort (default 10 attempts across >= 3 harnesses).
 * Every attempt verdict comes strictly from `gauntletVerdict` over proxy + anonymous public facts.
 *
 * A rehearsal can pass its own `harnessAgent` together with its own `startupProblem`. It then goes
 * through every check of a live cohort and starts no model.
 */
export async function runStagingCohort({
  targetOrigin,
  entries,
  allowLoopback = false,
  injectFirstPromoteRefusal = true,
  approveEnrollment,
  prepareEnrollmentApproval,
  runner,
  harnessAgent = runHarnessAgent,
  startupProblem = harnessStartupProblem,
  emit = () => {},
}) {
  const startedAt = performance.now();
  const originCheck = validateStagingAgentOrigin(targetOrigin, { allowLoopback });
  if (!originCheck.ok) {
    return {
      ok: false,
      exitCode: originCheck.exitCode,
      code: originCheck.code,
      results: [],
      scorecard: null,
      attempts: [],
    };
  }
  const upstreamOrigin = originCheck.origin;
  const results = [];
  const attempts = [];
  const checksLiveCohort =
    typeof runner !== "function" &&
    (harnessAgent === runHarnessAgent || startupProblem !== harnessStartupProblem);
  const harnesses = new Set(entries.map((entry) => entry.harness));
  const opportunities = new Map();
  let protocolDigest = null;

  if (checksLiveCohort) {
    const issues = [];
    const supportedHarnesses = new Set(HARNESS_ADAPTERS.map((adapter) => adapter.harness));
    if (entries.length !== GAUNTLET_REQUIRED_ATTEMPTS) issues.push("attempt_count");
    if (new Set(entries.map((entry) => entry.enrollmentId)).size !== entries.length) {
      issues.push("duplicate_enrollment");
    }
    if ([...harnesses].some((harness) => !supportedHarnesses.has(harness))) {
      issues.push("unknown_harness");
    }
    if (harnesses.size < GAUNTLET_MIN_HARNESS_COUNT) issues.push("insufficient_harness_diversity");
    if (entries.some((entry) => URL.parse(entry.joinUrl)?.origin !== upstreamOrigin)) {
      issues.push("join_origin_mismatch");
    }
    if (issues.length > 0) {
      const code = "GAUNTLET_STAGING_COHORT_INVALID";
      emit({ status: "fail", code, issues });
      return { ok: false, exitCode: 64, code, results, scorecard: null, attempts };
    }

    const measurableAttempts = entries.filter((entry) =>
      supportsFirstPromotionAccounting(entry.harness),
    ).length;
    const requiredCompletions = Math.ceil(GAUNTLET_REQUIRED_ATTEMPTS * GAUNTLET_PASS_FRACTION);
    if (measurableAttempts < requiredCompletions) {
      const code = "GAUNTLET_STAGING_TOKEN_ACCOUNTING_UNAVAILABLE";
      emit({
        status: "blocked",
        code,
        measurable_attempts: measurableAttempts,
        required_completions: requiredCompletions,
      });
      return { ok: false, exitCode: 78, code, results, scorecard: null, attempts };
    }
  }

  const approve = prepareEnrollmentApproval ? await prepareEnrollmentApproval() : approveEnrollment;
  if (checksLiveCohort) {
    const prerequisites = [...harnesses].flatMap((harness) => {
      const reason = startupProblem(harness);
      return reason === null ? [] : [{ harness, reason }];
    });
    if (prerequisites.length > 0) {
      const code = "GAUNTLET_STAGING_HARNESS_UNAVAILABLE";
      emit({ status: "blocked", code, prerequisites });
      return { ok: false, exitCode: 78, code, results, scorecard: null, attempts };
    }
    for (const { problemId } of entries) {
      if (!opportunities.has(problemId))
        opportunities.set(
          problemId,
          await inspectClaimOpportunity(upstreamOrigin, problemId, allowLoopback),
        );
    }
    protocolDigest = await readProtocolDigest(upstreamOrigin);
    const preflight = assessClaimOpportunities(entries, opportunities);
    const code = "GAUNTLET_STAGING_CLAIM_OPPORTUNITIES";
    emit({ code, protocol_digest: protocolDigest, ...preflight });
    if (preflight.status === "blocked")
      return { ok: false, exitCode: 78, code, results, scorecard: null, attempts };
  }
  for (const entry of entries) {
    const attemptStartedAt = performance.now();
    const proxy = await startStagingRecordingProxy({
      upstreamOrigin,
      enrollmentId: entry.enrollmentId,
      enrollmentSecret: entry.secret,
      injectFirstPromoteRefusal,
    });
    const proxyJoinUrl = `${proxy.origin}/join/${entry.enrollmentId}#${entry.secret}`;
    let runOutcome;
    let measuredPromotion;
    let approvalPromise = Promise.resolve();
    const approval = new AbortController();
    try {
      if (approve) {
        approvalPromise = Promise.resolve(
          approve({
            enrollmentId: entry.enrollmentId,
            sponsorId: entry.sponsorId,
            problemId: entry.problemId,
            attemptIndex: entry.attemptIndex,
            signal: approval.signal,
            waitForRegistration: proxy.waitForRegistration,
          }),
        );
        // Attach immediately; the agent may fail before the sponsor poll settles.
        approvalPromise.catch(() => {});
      }
      if (typeof runner === "function") {
        runOutcome = await runner({
          attemptIndex: entry.attemptIndex,
          harness: entry.harness,
          joinUrl: proxyJoinUrl,
          proxyOrigin: proxy.origin,
          problemId: entry.problemId,
          sponsorId: entry.sponsorId,
        });
      } else {
        const harnessResult = await harnessAgent(entry.harness, proxyJoinUrl, {
          timeoutMs: 240_000,
          firstPromotionAt: () => {
            measuredPromotion = firstPromotion(proxy.snapshot(), entry);
            return measuredPromotion?.at;
          },
        });
        if (harnessResult.unavailable) {
          const code = "GAUNTLET_STAGING_HARNESS_UNAVAILABLE";
          emit({
            status: "blocked",
            code,
            prerequisites: [{ harness: entry.harness, reason: harnessResult.unavailable }],
          });
          return {
            ok: false,
            exitCode: 78,
            code,
            results,
            scorecard: null,
            attempts,
          };
        }
        runOutcome = {
          tokensUsed:
            typeof harnessResult.firstPromotionTokenUsage?.totalTokens === "number" &&
            Number.isSafeInteger(harnessResult.firstPromotionTokenUsage.totalTokens)
              ? harnessResult.firstPromotionTokenUsage.totalTokens
              : 0,
          wholeSessionTokens: harnessResult.tokens ?? null,
          wholeSessionTokenUsage: harnessResult.tokenUsage ?? null,
          firstPromotionTokenUsage: harnessResult.firstPromotionTokenUsage ?? null,
        };
      }
    } finally {
      approval.abort();
      try {
        await approvalPromise;
      } finally {
        await proxy.close();
      }
    }

    const snap = proxy.snapshot();
    const receipts = snap.evidence.flatMap((observation) =>
      observation.claim_receipt ? [observation.claim_receipt] : [],
    );
    const publicClaims = receipts.length
      ? await fetchAnonymousPublicClaims(upstreamOrigin, entry.problemId, receipts)
      : [];
    const verdict = gauntletVerdict({
      fellow: snap.fellow,
      sponsorId: entry.sponsorId,
      problemId: entry.problemId,
      sessions: snap.sessions,
      publicClaims,
      observations: snap.evidence,
      injected: snap.injected,
      secretSeenInPaths: snap.secretSeenInPaths,
    });

    const verifiedPromotion = firstPromotion(snap, entry, publicClaims);
    const boundaryVerified =
      verifiedPromotion &&
      (typeof runner === "function" ||
        verifiedPromotion.started_order === measuredPromotion?.started_order);
    const tokensUsed =
      boundaryVerified &&
      typeof runOutcome?.tokensUsed === "number" &&
      Number.isSafeInteger(runOutcome.tokensUsed) &&
      runOutcome.tokensUsed >= 0
        ? runOutcome.tokensUsed
        : 0;
    const offeredMoveFollowed = verifiedPromotion
      ? followedOfferedFirstClaim(snap.evidence, verifiedPromotion, entry.problemId)
      : null;
    const completed = verdict.completed === true && offeredMoveFollowed === true && tokensUsed > 0;
    const failures = [...verdict.failures];
    if (offeredMoveFollowed === false) failures.push("offered state-claim move was not verified");
    if (tokensUsed === 0) failures.push("reconciled positive token count missing");
    const result = {
      attemptIndex: entry.attemptIndex,
      harness: entry.harness,
      completed,
      tokensUsed,
      stageReached: deepestStateStage(verdict.reached),
    };
    // Count responses delivered to the agent through the verified promotion receipt.
    const throughPromotion = verifiedPromotion
      ? snap.observations.filter(
          (observation) =>
            observation.completed_order !== null &&
            observation.completed_order <= verifiedPromotion.completed_order,
        )
      : null;
    const attemptSummary = {
      type: "attempt",
      attempt_index: entry.attemptIndex,
      harness: entry.harness,
      problem_id: entry.problemId,
      opportunity: opportunities.get(entry.problemId)?.state ?? null,
      duration_ms: Math.round(performance.now() - attemptStartedAt),
      completed,
      offered_move_followed: offeredMoveFollowed,
      tokens_used: tokensUsed,
      whole_session_tokens: runOutcome?.wholeSessionTokens ?? null,
      whole_session_token_usage: runOutcome?.wholeSessionTokenUsage ?? null,
      first_promotion_token_usage:
        tokensUsed > 0 ? (runOutcome?.firstPromotionTokenUsage ?? null) : null,
      served_bytes: snap.servedBytes,
      served_bytes_to_first_promotion:
        throughPromotion?.reduce((sum, observation) => sum + observation.bytes, 0) ?? null,
      requests_to_first_promotion: throughPromotion?.length ?? null,
      stage_reached: result.stageReached,
      reached: verdict.reached,
      missing: verdict.missing,
      failures,
    };
    results.push(result);
    attempts.push(attemptSummary);
    emit(attemptSummary);
  }

  const scorecard = scoreGauntlet(results);
  const summary = {
    type: "scorecard",
    status: scorecard.passed ? "pass" : "fail",
    code: scorecard.passed ? "GAUNTLET_STAGING_PASS" : "GAUNTLET_STAGING_FAILED",
    required_attempts: GAUNTLET_REQUIRED_ATTEMPTS,
    total: scorecard.total,
    completed: scorecard.completed,
    harnesses: scorecard.harnesses,
    median_tokens: scorecard.medianTokens,
    protocol_digest: protocolDigest,
    duration_ms: Math.round(performance.now() - startedAt),
    passed: scorecard.passed,
  };
  emit(summary);
  return {
    ok: scorecard.passed,
    exitCode: scorecard.passed ? 0 : 1,
    code: summary.code,
    results,
    scorecard,
    attempts,
  };
}
