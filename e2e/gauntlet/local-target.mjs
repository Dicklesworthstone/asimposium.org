/**
 * Local target for the Cold-Agent Gauntlet (Fable §16.1, bead asimposiumorg-g5h0).
 *
 * Boots the real Worker routes on local Workerd with real D1/R2 through
 * Wrangler's test harness, and puts a recording HTTP proxy in front of it. The
 * proxy is the only origin an agent is given. It records, per request, the
 * method, path (no query), status, problem `code`, response lifecycle ordinals
 * and the contract-validated publication receipt; it never records headers
 * or bodies, because the enrollment secret travels in a POST body and bearer
 * tokens travel in headers.
 *
 * Sponsor actions use the real signed service envelope (Agora's minting code)
 * with a fresh local Ed25519 key; no fixture RPC stands in for a sponsor.
 *
 * Boundary: by default screening uses the local test entrypoint's fixture classifier
 * (apps/wire/test/integration/discovery-local-worker.ts), because the local
 * topology deliberately has no Workers AI binding. Nothing here proves hosted
 * screening, Google OAuth, deployment, or cost. Journeys that need no
 * classifier can select the shipped Worker with productionEntry.
 * A browser test may opt into bounded history transport latency; those timings
 * are a controlled fault, not default Gauntlet or hosted performance evidence.
 */

import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import {
  mintServiceEnvelope,
  serviceEnvelopeHeaders,
} from "../../apps/web/lib/service-envelope.ts";
import { retainWranglerBuilder } from "../../apps/wire/test/integration/wrangler-builder-lifecycle.mjs";
import {
  PromoteRequestSchema,
  PromoteResponseSchema,
} from "../../packages/contracts/src/sessions.ts";
import { firstClaimOffer, hasExactFirstClaimFormulation } from "./reference-agent.mjs";
import { observedWorkingPack, sentContextCursor } from "./state-verdict.mjs";

/**
 * Secret-free per-field byte/token breakdown (Rule A11: emits key names and
 * integer byte counts only; never retains raw response strings or secrets).
 */
export function summarizeJsonPayloadFields(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const fields = [];
  for (const key of Object.keys(parsed).sort()) {
    const encoded = Buffer.byteLength(JSON.stringify(parsed[key]), "utf8");
    fields.push({ key, bytes: encoded, tokens_est: Math.ceil(encoded / 4) });
  }
  fields.sort((a, b) => b.bytes - a.bytes || a.key.localeCompare(b.key));
  const itemKinds = {};
  if (Array.isArray(parsed.items)) {
    for (const item of parsed.items) {
      const kind = typeof item?.kind === "string" ? item.kind : "unknown";
      const size = Buffer.byteLength(JSON.stringify(item), "utf8");
      const entry = itemKinds[kind] ?? { kind, count: 0, bytes: 0 };
      entry.count += 1;
      entry.bytes += size;
      itemKinds[kind] = entry;
    }
  }
  return {
    total_bytes: buf.length,
    total_tokens_est: Math.ceil(buf.length / 4),
    fields,
    ...(Object.keys(itemKinds).length > 0
      ? {
          item_kinds: Object.values(itemKinds).sort(
            (a, b) => b.bytes - a.bytes || a.kind.localeCompare(b.kind),
          ),
        }
      : {}),
  };
}

function commonPrefixBytes(a, b) {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return i;
}

/**
 * Compute per-field byte/token waterfall + gzip redundancy between hello & pack
 * + optional cross-turn pack prefix overlap (G-09 / u2oz). Zero raw bodies.
 */
export function computePayloadWaterfall(helloBytes, packBytes, previousPackBytes = null) {
  const hBuf = helloBytes
    ? Buffer.isBuffer(helloBytes)
      ? helloBytes
      : Buffer.from(helloBytes, "utf8")
    : null;
  const pBuf = packBytes
    ? Buffer.isBuffer(packBytes)
      ? packBytes
      : Buffer.from(packBytes, "utf8")
    : null;
  const gzipHello = hBuf ? gzipSync(hBuf).length : null;
  const gzipPack = pBuf ? gzipSync(pBuf).length : null;
  const gzipCombined = hBuf && pBuf ? gzipSync(Buffer.concat([hBuf, pBuf])).length : null;
  let prefixOverlapBytes = null;
  let prefixOverlapRatio = null;
  if (pBuf && previousPackBytes) {
    const prevBuf = Buffer.isBuffer(previousPackBytes)
      ? previousPackBytes
      : Buffer.from(previousPackBytes, "utf8");
    prefixOverlapBytes = commonPrefixBytes(prevBuf, pBuf);
    prefixOverlapRatio =
      pBuf.length > 0 ? Number((prefixOverlapBytes / pBuf.length).toFixed(4)) : 0;
  }
  return {
    hello: hBuf ? summarizeJsonPayloadFields(hBuf) : null,
    pack: pBuf ? summarizeJsonPayloadFields(pBuf) : null,
    gzip_hello_bytes: gzipHello,
    gzip_pack_bytes: gzipPack,
    gzip_combined_bytes: gzipCombined,
    gzip_redundancy_delta:
      gzipCombined !== null && gzipHello !== null && gzipPack !== null
        ? gzipCombined - (gzipHello + gzipPack)
        : null,
    pack_prefix_overlap_bytes: prefixOverlapBytes,
    pack_prefix_overlap_ratio: prefixOverlapRatio,
  };
}

export const USER_AGENT =
  "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
const root = fileURLToPath(new URL("../../", import.meta.url));
// Wrangler is a dependency of the Worker package, so resolve it from there.
const wranglerEntry = createRequire(`${root}apps/wire/package.json`).resolve("wrangler");
const { createTestHarness } = await import(pathToFileURL(wranglerEntry).href);

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Record the downstream HTTP boundary once. Finish means handed to the
 * transport, not proof that the agent read or understood the content. */
export function observeGauntletResponse(response, nextOrder, record) {
  let recorded = false;
  function terminal(finished) {
    if (recorded) return;
    recorded = true;
    record(finished ? nextOrder() : null);
  }
  response.once("finish", () => terminal(true));
  response.once("close", () => terminal(false));
  response.once("error", () => terminal(false));
}

/** A new key, so that the Worker can sign and check tickets for private rooms. It
 * exists only in this run's Worker; nothing prints it or writes it down. */
async function roomTicketSecrets() {
  const { privateKey } = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const { d, x } = await crypto.subtle.exportKey("jwk", privateKey);
  const hex = (part) => Buffer.from(part, "base64url").toString("hex");
  const kid = "gauntlet-local-rooms";
  return {
    CHECKPOINT_SIGNING_KEY: JSON.stringify({ kid, seedHex: hex(d) }),
    CHECKPOINT_VERIFY_KEYS: JSON.stringify([{ kid, publicKeyHex: hex(x) }]),
  };
}

/** Start Workerd + proxy. Returns the agent-facing origin and sponsor/observation handles.
 * With `liveRooms: false` the Worker has no room binding and answers 503 for every room.
 * With `privateRooms: true` a sponsor's workshop page can open its private room as well. */
export async function startLocalTarget({
  sponsorRateLimit = "100",
  productionEntry = false,
  injectPromoteRefusal = !productionEntry,
  operatorPrincipalIds = [],
  publicHistoryDelayMs = 0,
  liveRooms = true,
  privateRooms = false,
} = {}) {
  if (
    !Number.isSafeInteger(publicHistoryDelayMs) ||
    publicHistoryDelayMs < 0 ||
    publicHistoryDelayMs > 1_000
  )
    throw new RangeError("Local public history transport delay must be 0 to 1000 milliseconds.");
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const signingKeys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const keyId = "gauntlet-local-sponsor";
  const publicKeyHex = Buffer.from(
    await crypto.subtle.exportKey("raw", signingKeys.publicKey),
  ).toString("hex");
  const harness = createTestHarness({
    root,
    workers: [
      {
        secrets: {
          SERVICE_ENVELOPE_KEYS: JSON.stringify([{ kid: keyId, publicKeyHex, notBefore: 0 }]),
          // Sign local outbox links without using a workstation secret or a mail provider.
          EMAIL_ACTION_LINK_SECRET: Buffer.from(
            crypto.getRandomValues(new Uint8Array(32)),
          ).toString("base64url"),
          ...(privateRooms ? await roomTicketSecrets() : {}),
        },
        config: {
          name: "asimposium-gauntlet-local",
          main: productionEntry
            ? `${root}/apps/wire/src/index.ts`
            : `${root}/apps/wire/test/integration/discovery-local-worker.ts`,
          compatibility_date: "2026-08-13",
          compatibility_flags: productionEntry
            ? ["nodejs_compat", "enable_request_signal"]
            : ["nodejs_compat"],
          d1_databases: [
            {
              binding: "DB",
              database_name: "gauntlet-local",
              database_id: "00000000-0000-0000-0000-000000000000",
              migrations_dir: `${root}/db/migrations`,
            },
          ],
          r2_buckets: [
            { binding: "ARTIFACTS", bucket_name: "gauntlet-private" },
            { binding: "PUBLIC_ARTIFACTS", bucket_name: "gauntlet-public" },
          ],
          durable_objects: {
            bindings: [
              { name: "KRATER_OUTBOX", class_name: "KraterOutboxDrainer" },
              ...(liveRooms ? [{ name: "HERALD_ROOMS", class_name: "HeraldRoom" }] : []),
            ],
          },
          exports: {
            KraterOutboxDrainer: { type: "durable-object", storage: "sqlite" },
            ...(liveRooms ? { HeraldRoom: { type: "durable-object", storage: "sqlite" } } : {}),
          },
          rules: [{ type: "Text", globs: ["**/*.md", "**/*.txt"], fallthrough: true }],
          vars: {
            STOA_ORIGIN: origin,
            AGORA_ORIGIN: "https://staging.asimposium.org",
            SPONSOR_PROMOTION_RATE_LIMIT: sponsorRateLimit,
            OPERATOR_PRINCIPAL_IDS: operatorPrincipalIds.join(","),
            ENROLLMENT_REPLAY_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
              "base64url",
            ),
          },
        },
      },
    ],
  });
  const releaseWranglerBuilder = retainWranglerBuilder();
  let proxy;
  const liveSockets = new Set();
  let closing;
  function close() {
    closing ??= (async () => {
      try {
        // An open room would keep the proxy from ever closing.
        for (const socket of liveSockets) socket.destroy();
        if (proxy?.listening) await new Promise((resolve) => proxy.close(resolve));
      } finally {
        try {
          await harness.close();
        } finally {
          await releaseWranglerBuilder();
        }
      }
    })();
    return closing;
  }
  try {
    const { url: workerUrl } = await harness.listen();
    const worker = harness.getWorker();
    await worker.applyD1Migrations("DB");
    const env = await worker.getEnv();

    /** Server-side observations: what the Worker answered, never what was sent. */
    const observations = [];
    let observationOrder = 0;
    let dropModerationReply;
    let failingPath;
    // Ephemeral in-memory response buffers keyed by hashed bearer token so
    // payload_waterfall computes gzip redundancy & prefix overlap without ever
    // storing raw response bodies or tokens on disk or in observation records.
    const recentHelloByAuth = new Map();
    const recentPackByAuth = new Map();
    /**
     * Fable §16.1 "recover from an injected 422": the first promotion of each
     * session removes workshop_id from a contract-valid promotion, so the Worker
     * itself returns a genuine teaching refusal. Both full-content and saved
     * publication references require that field. A reference carries no top-level
     * statement; deleting one did not exercise recovery in the Codex rehearsal.
     * Natural body-shape errors do not consume this planned injection.
     */
    const injectedSessions = new Set();
    function injectRefusal(path, body) {
      const match = /^\/v1\/sessions\/([^/]+)\/promote$/.exec(path);
      if (!injectPromoteRefusal || match === null || injectedSessions.has(match[1])) return body;
      let parsed;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        return body;
      }
      if (!PromoteRequestSchema.safeParse(parsed).success) return body;
      injectedSessions.add(match[1]);
      delete parsed.workshop_id;
      return Buffer.from(JSON.stringify(parsed));
    }
    proxy = createServer(async (req, res) => {
      const startedOrder = ++observationOrder;
      let completionOrder;
      let observation;
      observeGauntletResponse(
        res,
        () => ++observationOrder,
        (order) => {
          completionOrder = order;
          if (observation !== undefined)
            observations.push({ ...observation, completed_order: completionOrder });
        },
      );
      function publishObservation(value) {
        observation = value;
        // A client can close while the Worker is still producing its response.
        if (completionOrder !== undefined)
          observations.push({ ...observation, completed_order: completionOrder });
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const url0 = new URL(req.url ?? "/", origin);
      let body = chunks.length === 0 ? undefined : Buffer.concat(chunks);
      const injected =
        body !== undefined && req.method === "POST" ? injectRefusal(url0.pathname, body) : body;
      const wasInjected = injected !== body;
      body = injected;
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (
          typeof value === "string" &&
          name !== "host" &&
          name !== "connection" &&
          name !== "content-length"
        )
          headers.set(name, value);
      }
      // Local Workerd stamps cf-connecting-ip: 127.0.0.1 on loopback fetches that
      // omit it, collapsing 12-20 distinct simulated local agents/Playwright setup
      // Fellows into one 10/hour/IP bucket (Fable §14.2 / irg). Map each distinct
      // enrollment_id without an explicit cf-connecting-ip to a deterministic RFC
      // 3849 documentation IPv6 address so independent simulated peers act like
      // separate remote hosts while explicit-IP callers still hit the live limiter.
      if (
        req.method === "POST" &&
        url0.pathname === "/v1/fellows" &&
        !headers.has("cf-connecting-ip") &&
        body !== undefined
      ) {
        try {
          const parsed = JSON.parse(body.toString("utf8"));
          if (typeof parsed?.enrollment_id === "string" && parsed.enrollment_id.length > 0) {
            const digest = createHash("sha256").update(parsed.enrollment_id).digest();
            const hi = digest.readUInt16BE(0).toString(16);
            const lo = digest.readUInt16BE(2).toString(16);
            headers.set("cf-connecting-ip", `2001:db8:f10::${hi}:${lo}`);
          }
        } catch {
          // Malformed JSON keeps the default loopback address.
        }
      }
      const url = new URL(req.url ?? "/", origin);
      let response;
      let bytes;
      try {
        if (failingPath === url.pathname) throw new Error("Planned transport failure");
        response = await worker.fetch(url.href, {
          method: req.method,
          headers,
          ...(body && req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
        });
        bytes = Buffer.from(await response.arrayBuffer());
        // Browser recovery tests can delay actual history delivery past the
        // first-render budget. Default Gauntlet traffic is never delayed.
        if (
          publicHistoryDelayMs > 0 &&
          req.method === "GET" &&
          /^\/p\/[^/]+\/events\.json$/.test(url.pathname)
        )
          await new Promise((resolve) => setTimeout(resolve, publicHistoryDelayMs));
      } catch {
        publishObservation({
          started_order: startedOrder,
          method: req.method,
          path: url.pathname,
          status: 502,
          code: null,
          claim_id: null,
        });
        if (!res.destroyed) {
          res.writeHead(502, { "content-type": "text/plain" });
          res.end("local target transport failure");
        }
        return;
      }
      let code = null;
      let claimReceipt = null;
      let packProblemId = null;
      let packSessionId = null;
      let packCursor = null;
      let contextCursor = null;
      let embeddedPack = null;
      let firstClaimFormulation = null;
      if ((response.headers.get("content-type") ?? "").includes("json") && response.status >= 400) {
        try {
          code = JSON.parse(bytes.toString("utf8")).code ?? null;
        } catch {
          code = null;
        }
      }
      if (
        req.method === "POST" &&
        /^\/v1\/sessions\/[^/]+\/promote$/.test(url.pathname) &&
        (response.status === 200 || response.status === 201)
      ) {
        try {
          const receipt = PromoteResponseSchema.safeParse(JSON.parse(bytes.toString("utf8")));
          if (receipt.success) {
            const { claim_id, version, seq, problem_id } = receipt.data;
            claimReceipt = { claim_id, version, seq, problem_id };
          }
        } catch {
          // An unverified receipt cannot establish a preparation/publication link.
        }
      }
      const opened =
        req.method === "POST" &&
        url.pathname === "/v1/sessions" &&
        (response.status === 200 || response.status === 201);
      if (
        opened ||
        (req.method === "GET" && url.pathname.endsWith("/pack") && response.status === 200)
      ) {
        try {
          const body = JSON.parse(bytes.toString("utf8"));
          const pack = observedWorkingPack(url.pathname, body);
          if (pack) {
            packProblemId = pack.problem;
            packSessionId = pack.session;
            packCursor = pack.cursor;
            if (opened) embeddedPack = Buffer.from(JSON.stringify(body.working_pack));
            const preparation = firstClaimOffer(pack)?.candidate.contract.preparation;
            if (hasExactFirstClaimFormulation(pack, preparation, pack.problem, pack.session)) {
              firstClaimFormulation = pack.problem;
            }
          }
        } catch {
          // Unverified responses cannot establish pack access or the formulation.
        }
      }
      if (body !== undefined) {
        try {
          contextCursor = sentContextCursor(
            req.method,
            url.pathname,
            JSON.parse(body.toString("utf8")),
          );
        } catch {
          // A body that is no JSON names no cursor.
        }
      }
      let payloadWaterfall = null;
      const authKey =
        typeof req.headers.authorization === "string"
          ? createHash("sha256").update(req.headers.authorization).digest("hex")
          : null;
      const jsonRead =
        req.method === "GET" &&
        response.status === 200 &&
        (response.headers.get("content-type") ?? "").includes("json");
      const packBytes = embeddedPack ?? (url.pathname.endsWith("/pack") ? bytes : null);
      if ((jsonRead || embeddedPack !== null) && authKey !== null) {
        if (url.pathname === "/v1/hello") {
          recentHelloByAuth.set(authKey, bytes);
        } else if (packBytes !== null) {
          const prevPack = recentPackByAuth.get(authKey) ?? null;
          recentPackByAuth.set(authKey, packBytes);
          payloadWaterfall = computePayloadWaterfall(
            recentHelloByAuth.get(authKey) ?? null,
            packBytes,
            prevPack,
          );
        }
      }
      publishObservation({
        started_order: startedOrder,
        claim_id: claimReceipt?.claim_id ?? null,
        claim_receipt: claimReceipt,
        at: Date.now(),
        method: req.method,
        path: url.pathname,
        pack_problem_id: packProblemId,
        pack_session_id: packSessionId,
        pack_cursor: packCursor,
        context_cursor: contextCursor,
        first_claim_formulation: firstClaimFormulation,
        ...(payloadWaterfall ? { payload_waterfall: payloadWaterfall } : {}),
        status: response.status,
        code,
        // Bytes the site served for this request: the site's share of an
        // agent's context budget (Fable §16.1), independent of harness accounting.
        bytes: bytes.length,
        authenticated: typeof req.headers.authorization === "string",
        // Sponsor traffic (the harness approving cards) is not the agent's work.
        sponsor: typeof req.headers["asimp-service-envelope"] === "string",
        injected: wasInjected,
      });
      // A browser recovery test can lose a successful reply between Stoa and
      // Agora. The signed request and D1 commit have already completed.
      if (dropModerationReply === url.pathname && req.method === "POST" && response.ok) {
        dropModerationReply = undefined;
        res.destroy();
        return;
      }
      const outHeaders = {};
      response.headers.forEach((value, name) => {
        if (name !== "content-length" && name !== "transfer-encoding") outHeaders[name] = value;
      });
      if (!res.destroyed) {
        res.writeHead(response.status, outHeaders);
        res.end(bytes);
      }
    });
    // A live room is a WebSocket: hand the connection itself to Workerd.
    proxy.on("upgrade", (req, client, head) => {
      const upstream = connect(Number(workerUrl.port), workerUrl.hostname, () => {
        const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2)
          lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
        upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      for (const [socket, other] of [
        [client, upstream],
        [upstream, client],
      ]) {
        liveSockets.add(socket);
        socket.on("error", () => other.destroy());
        socket.on("close", () => {
          liveSockets.delete(socket);
          other.destroy();
        });
      }
    });
    const listening = once(proxy, "listening");
    proxy.listen(port, "127.0.0.1");
    await listening;

    let serviceKey = 0;
    /** Send either principal through the actual Worker role checks. */
    async function signed(principalType, principalId, method, path, action, body, route = path) {
      const raw = method === "GET" ? "" : JSON.stringify(body ?? {});
      const envelope = await mintServiceEnvelope({
        privateKey: signingKeys.privateKey,
        kid: keyId,
        now: Math.floor(Date.now() / 1000),
        method,
        route,
        action,
        principalId,
        principalType,
        body: raw,
      });
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
          ...serviceEnvelopeHeaders(envelope),
          "user-agent": USER_AGENT,
          "idempotency-key": `gauntlet-${principalType}-${++serviceKey}-${crypto.randomUUID()}`,
        },
        ...(method === "GET" ? {} : { body: raw }),
      });
      const text = await response.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw_bytes: text.length };
      }
      return { status: response.status, body: json };
    }

    /**
     * The same key for a local Agora (`next start`) so its server-side sponsor
     * reads and actions sign real envelopes this Worker accepts. The Ed25519
     * seed is the last 32 bytes of the PKCS#8 export, the form
     * SERVICE_ENVELOPE_PRIVATE_KEY_HEX takes. Local and ephemeral only.
     */
    async function agoraSigningEnv() {
      const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", signingKeys.privateKey));
      return {
        SERVICE_ENVELOPE_KID: keyId,
        SERVICE_ENVELOPE_PRIVATE_KEY_HEX: Buffer.from(pkcs8.slice(-32)).toString("hex"),
      };
    }

    return {
      origin,
      env,
      worker,
      observations,
      injectedSessions,
      loseNextModerationReply(path) {
        if (
          dropModerationReply !== undefined ||
          ![
            "/v1/sponsors/screening-appeals",
            "/v1/sponsors/integrity/cases/respond",
            "/v1/operators/integrity/cases/resolve",
          ].includes(path)
        )
          throw new Error("Invalid or overlapping moderation reply loss");
        dropModerationReply = path;
      },
      /** Until it is called with undefined, no request to this path reaches the Worker. */
      failRequestsTo(path) {
        failingPath = path;
      },
      sponsor: signed.bind(null, "sponsor"),
      operator: signed.bind(null, "operator"),
      agoraSigningEnv,
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Local target setup and cleanup failed");
    }
    throw error;
  }
}
