import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { resolve } from "node:path";
import { firstClaimMove } from "../../apps/wire/src/mega-commands/ledger-moves.ts";
import { MOVE_TEMPLATES } from "../../packages/contracts/src/moves.ts";
import {
  SessionCloseRequestSchema,
  WorkshopPushRequestSchema,
} from "../../packages/contracts/src/sessions.ts";
import {
  STATEMENTS_SCHEMA_ID,
  statementVersionPath,
} from "../../packages/contracts/src/statements.ts";
import claimFaceFixture from "../../packages/contracts/test/fixtures/valid/ledger-claim-face.json";
import { readCeremonyStream } from "../../scripts/ceremony-trend-check.ts";
import { gauntletRunBinding } from "./scorecard.ts";
import {
  assessClaimOpportunities,
  fetchAnonymousPublicClaims,
  inspectClaimOpportunity,
  parseJoinUrlsFile,
  planCohortRoster,
  planStagingCohort,
  runStagingCohort,
  startStagingRecordingProxy,
  validateStagingAgentOrigin,
} from "./staging-product-flow.mjs";
import type { ClaudePromotionTokenUsage } from "./token-accounting.ts";
import type { CodexPromotionTokenUsage } from "./token-accounting-codex.ts";

const PROBLEM_ID = "P-STAGING-REHEARSAL";
const SPONSOR_ID = "usr_staging_rehearsal_sponsor";
const STATEMENT_PUBLICATION_SEQ = 2;
const CLOSED_CLAIMS = [
  { claim_id: "C-91", version: 1, disposition: "withdrawn" },
  { claim_id: "C-92", version: 1, disposition: "refuted" },
] as const;

function publicClaimFace(
  problem: string,
  claimId: string,
  fellow: string,
  session: string,
  {
    version = 1,
    seq = 2,
    falsifier = "Exhibit an integer n with 2n mod 2 != 0.",
    kind = "conjecture",
    statement,
  }: { version?: number; seq?: number; falsifier?: string; kind?: string; statement?: string } = {},
) {
  return {
    ...claimFaceFixture,
    problem,
    cursor: Math.max(claimFaceFixture.cursor, seq),
    claim_state: { ...claimFaceFixture.claim_state, claim_id: claimId, version },
    items: [
      {
        ...claimFaceFixture.items[0],
        id: `${claimId}@${version}`,
        body: JSON.stringify({
          problem,
          claim_id: claimId,
          version,
          seq,
          kind,
          fellow,
          session,
          falsifier,
          statement,
        }),
      },
    ],
  };
}

/**
 * Unit-level canned upstream over TCP, exercising proxy bookkeeping and scoring.
 * Native Workerd coverage separately proves the actual enrollment and ledger paths.
 */
async function startLoopbackStagingServer(
  options: {
    closeReceipt?: "wrong-session" | "malformed";
    packResponse?: "malformed" | "wrong-session" | "wrong-problem" | "other-profile" | "public";
    offer?: "absent" | "other-move" | "no-formulation";
    closedOffer?: "valid" | "missing" | "wrong-path";
    closedResponse?:
      | "wrong-state"
      | "wrong-version"
      | "wrong-cursor"
      | "wrong-etag"
      | "omitted-content"
      | "missing-statement"
      | "blank-statement"
      | "not-modified";
    alternativeOffer?:
      | "first"
      | "second"
      | "ambiguous"
      | "overlong"
      | "foreign"
      | "malformed"
      | "wrong-cut"
      | "untrusted";
    jsonStatementAction?: "advertised" | "missing" | "after-pack";
    offerPaths?: "bound" | "template" | "foreign-promotion" | "foreign-workshop";
    statementResponse?:
      | "wrong-location"
      | "wrong-etag"
      | "weak-etag"
      | "wrong-media"
      | "not-modified"
      | "wrong-version-body"
      | "other-publication"
      | "incomplete-json";
    stallCard?: boolean;
    stallClaims?: boolean;
  } = {},
) {
  let cardReadStarted!: () => void;
  const cardRead = new Promise<void>((resolve) => {
    cardReadStarted = resolve;
  });
  const enrollments = new Map<
    string,
    {
      secret: string;
      approved: boolean;
      fellowId: string;
      token: string;
      flowHandle: string;
    }
  >();
  const tokens = new Map<string, { fellowId: string; sponsorId: string }>();
  const sessions = new Map<string, { fellowId: string; problemId: string }>();
  const publicClaims: Array<{
    claim_id: string;
    kind: string;
    statement: string;
    falsifier: string;
    author_fellow_id: string;
    session_id: string;
    seq: number;
  }> = [];
  let advancePublicVersion = false;
  let wrongPublicSequence = false;
  let seq = options.jsonStatementAction || options.closedOffer ? 5 : 0;

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
    };

    if (req.method === "GET" && url.pathname.startsWith("/join/")) {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
      res.end(
        `# Join Capsule\nPOST ${origin}/v1/fellows with enrollment_id and fragment secret.\n`,
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/fellows") {
      const body = JSON.parse(bodyText) as { enrollment_id: string; secret: string };
      const en = enrollments.get(body.enrollment_id);
      if (!en || en.secret !== body.secret) {
        return json(401, { code: "PAIRING_INVALID" });
      }
      return json(202, {
        flow_handle: en.flowHandle,
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/fellows/flow") {
      const body = JSON.parse(bodyText) as { flow_handle: string };
      const en = [...enrollments.values()].find((e) => e.flowHandle === body.flow_handle);
      if (!en) return json(400, { code: "FLOW_INVALID" });
      if (!en.approved)
        return json(200, { status: "authorization_pending", retry_after_seconds: 5 });
      return json(200, {
        status: "approved",
        token: en.token,
        hello_url: `${origin}/v1/hello`,
        suggested_next: "GET /v1/hello with the bearer token",
      });
    }

    const statementPath = new RegExp(`^/p/${PROBLEM_ID}/statements/([12])\\.(md|json)$`).exec(
      url.pathname,
    );
    if ((req.method === "GET" || req.method === "HEAD") && statementPath) {
      const [, version, format] = statementPath;
      const body =
        format === "md"
          ? "# Exact formulation\n\nThe integers in the finite range share a testable property.\n"
          : JSON.stringify({
              schema: STATEMENTS_SCHEMA_ID,
              problem_id: PROBLEM_ID,
              cursor: Number(url.searchParams.get("through")),
              statement: {
                version: options.statementResponse === "wrong-version-body" ? 2 : Number(version),
                title: "Parity",
                statement: "Check parity under multiplication.",
                falsifier:
                  options.statementResponse === "incomplete-json"
                    ? undefined
                    : "Exhibit a counterexample.",
                motivation: "Verify elementary arithmetic.",
                updated_at: "2026-12-07T00:00:00.000Z",
                source_fellow_id: "fellow_formulation_author",
                acting_principal: { type: "sponsor", id: SPONSOR_ID },
                publication: {
                  event_id: "e2",
                  seq:
                    options.jsonStatementAction === "after-pack"
                      ? Number(url.searchParams.get("through"))
                      : options.statementResponse === "other-publication"
                        ? 1
                        : STATEMENT_PUBLICATION_SEQ,
                  payload_sha256: "0".repeat(64),
                },
              },
            });
      const digest = createHash("sha256").update(`${format}\n`).update(body).digest("hex");
      let etag = `"${digest}"`;
      if (options.statementResponse === "weak-etag") etag = `W/${etag}`;
      if (options.statementResponse === "wrong-etag") etag = '"other"';
      const status = options.statementResponse === "not-modified" ? 304 : 200;
      res.writeHead(status, {
        "content-type":
          options.statementResponse === "wrong-media"
            ? "text/plain"
            : format === "json"
              ? "application/json"
              : "text/markdown",
        "content-location":
          options.statementResponse === "wrong-location"
            ? url.pathname
            : `${url.pathname}${url.search}`,
        etag,
      });
      res.end(body);
      return;
    }

    if (req.method === "GET" && url.pathname === `/p/${PROBLEM_ID}/claims.json`) {
      if (options.stallClaims) {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"claims":[');
        return;
      }
      return json(200, {
        problem_id: PROBLEM_ID,
        claims: publicClaims.map((claim) => ({ id: claim.claim_id })),
      });
    }
    const publicClaim = /^\/p\/[^/]+\/claims\/(C-[0-9]+)(?:@(1|2))?\.json$/.exec(url.pathname);
    if (req.method === "GET" && publicClaim) {
      const closed =
        options.closedOffer && CLOSED_CLAIMS.find(({ claim_id }) => claim_id === publicClaim[1]);
      if (closed) {
        const corrupt = closed === CLOSED_CLAIMS[1] ? options.closedResponse : undefined;
        const statement =
          corrupt === "missing-statement"
            ? undefined
            : corrupt === "blank-statement"
              ? " "
              : "The square of 2 is divisible by four.";
        const face = publicClaimFace(
          PROBLEM_ID,
          closed.claim_id,
          "earlier-fellow",
          `S-${"1".repeat(26)}`,
          {
            version: corrupt === "wrong-version" ? 2 : closed.version,
            seq: STATEMENT_PUBLICATION_SEQ,
            ...(statement === undefined ? {} : { statement }),
          },
        );
        const body = JSON.stringify({
          ...face,
          ...(corrupt === "omitted-content"
            ? { items: [], omitted: [{ reason: "content_unavailable" }] }
            : {}),
          cursor: Number(url.searchParams.get("through")) + Number(corrupt === "wrong-cursor"),
          claim_state: {
            ...face.claim_state,
            disposition: corrupt === "wrong-state" ? "withdrawn" : closed.disposition,
            status_basis: undefined,
            unchallenged: false,
          },
        });
        const digest = createHash("sha256").update("json\n").update(body).digest("hex");
        res.writeHead(corrupt === "not-modified" ? 304 : 200, {
          "content-type": "application/json",
          etag: corrupt === "wrong-etag" ? '"altered"' : `"${digest}"`,
        });
        res.end(body);
        return;
      }
      const claim = publicClaims.find((entry) => entry.claim_id === publicClaim[1]);
      if (!claim) return json(404, {});
      const later = advancePublicVersion && publicClaim[2] !== "1";
      return json(
        200,
        publicClaimFace(
          PROBLEM_ID,
          claim.claim_id,
          claim.author_fellow_id,
          later ? `S-${"9".repeat(26)}` : claim.session_id,
          {
            version: later ? 2 : 1,
            seq: claim.seq + Number(later || wrongPublicSequence),
            falsifier: claim.falsifier,
            kind: claim.kind,
          },
        ),
      );
    }
    const fellowCard = /^\/a\/([^/]+)\.json$/.exec(url.pathname);
    if (req.method === "GET" && fellowCard) {
      if (options.stallCard) {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"fellow_id":');
        cardReadStarted();
        return;
      }
      return json(200, {
        fellow_id: fellowCard[1],
        name: "staging-reference",
        model: "test/model",
        harness: "test",
        model_provenance: "self_declared",
        harness_provenance: "self_declared",
        current_sponsor_id: SPONSOR_ID,
        created_at: new Date().toISOString(),
        transfer_effective_at: null,
        sessions_count: 0,
        promoted_contributions: [],
        reviews: [],
        negative_history: [],
        omitted: [],
        calibration: {
          conjectures_promoted: 0,
          theorems_attempted: 0,
          refutations_self_corrected: null,
          refutations_externally_refuted: null,
          reviews_verified_survival: null,
        },
      });
    }

    const authHeader = req.headers.authorization ?? "";
    const rawToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    const principal = tokens.get(rawToken);
    if (!principal) {
      return json(401, { code: "FELLOW_TOKEN_INVALID" });
    }

    if (req.method === "GET" && url.pathname === "/v1/hello") {
      return json(200, {
        fellow: {
          fellow_id: principal.fellowId,
          name: "staging-reference",
          model: "test/model",
          harness: "test",
        },
        granted_scopes: ["promote"],
        granted_resources: { problem_binding: PROBLEM_ID },
        next_actions: [],
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/sessions") {
      const body = JSON.parse(bodyText) as { problem_id: string };
      const sessionId = `S-${String(++seq).padStart(26, "0")}`;
      sessions.set(sessionId, { fellowId: principal.fellowId, problemId: body.problem_id });
      return json(201, { session_id: sessionId, problem_id: body.problem_id });
    }

    const packSessionId = /^\/v1\/sessions\/([^/]+)\/pack$/.exec(url.pathname)?.[1];
    const packSession = packSessionId === undefined ? undefined : sessions.get(packSessionId);
    if (req.method === "GET" && packSession) {
      if (options.packResponse === "malformed") return json(200, { cursor: seq });
      const move = firstClaimMove(packSession.problemId, seq, 1, MOVE_TEMPLATES["state-claim"]);
      if (move !== null && options.offerPaths !== "template") {
        const foreign = `S-${"9".repeat(26)}`;
        const request = move.contract.request as Record<string, unknown>;
        request.path = `/v1/sessions/${options.offerPaths === "foreign-promotion" ? foreign : packSessionId}/promote`;
        const preparation = move.contract.preparation as Record<string, unknown>;
        const workshop = preparation.workshop_first as Record<string, unknown>;
        workshop.path = `/v1/sessions/${options.offerPaths === "foreign-workshop" ? foreign : packSessionId}/workshop`;
      }
      if (move && options.closedOffer) {
        const preparation = move.contract.preparation as Record<string, unknown>;
        move.refs.push(...CLOSED_CLAIMS.map(({ claim_id, version }) => `${claim_id}@${version}`));
        if (options.closedOffer !== "missing") {
          preparation.closed_routes = CLOSED_CLAIMS.map((closed) => ({
            ...closed,
            read: {
              method: "GET",
              path: `/p/${packSession.problemId}/claims/${closed.claim_id}@${closed.version}.json?through=${seq + Number(options.closedOffer === "wrong-path")}`,
            },
          }));
        }
      }
      const items = [];
      if (options.offer !== "absent") {
        const primary = { ...move, move: "review" };
        const another = { ...move, move: "formalize" };
        const alternatives = {
          first: [move],
          second: [another, move],
          ambiguous: [move, move],
          overlong: [primary, another, move],
          foreign: [{ ...move, refs: ["P-FOREIGN"] }],
          malformed: [{ ...move, contract: null }],
          "wrong-cut": [move],
          untrusted: [move],
        };
        items.push({
          kind: "move",
          id: "SYS-working-moves",
          scope: options.alternativeOffer === "untrusted" ? "ledger" : "system",
          untrusted: options.alternativeOffer === "untrusted",
          tokens: 10,
          why_included: "First claim offer",
          neutralized: [],
          body: JSON.stringify({
            captured_cursor: options.alternativeOffer === "wrong-cut" ? seq + 1 : seq,
            primary_move:
              options.offer === "other-move" || options.alternativeOffer ? primary : move,
            alternatives: options.alternativeOffer ? alternatives[options.alternativeOffer] : [],
          }),
        });
      }
      if (options.offer !== "no-formulation") {
        items.push({
          kind: "problem-formulation",
          id: "S@1",
          scope: "ledger",
          untrusted: true,
          tokens: 10,
          why_included: "Pinned formulation",
          neutralized: [],
          body: JSON.stringify({
            problem_id: packSession.problemId,
            statement_version: 1,
            title: "Parity",
            statement: "Check parity under multiplication.",
            motivation: "Verify elementary arithmetic.",
            falsifier: "Exhibit a counterexample.",
            publication: { event_id: "e1", seq: 1, payload_sha256: "0".repeat(64) },
          }),
        });
      }
      return json(200, {
        schema: "asimposium.pack.v1",
        face: "json",
        kind: "pack",
        session: options.packResponse === "wrong-session" ? `S-${"z".repeat(26)}` : packSessionId,
        problem: options.packResponse === "wrong-problem" ? "P-FOREIGN" : packSession.problemId,
        profile: options.packResponse === "other-profile" ? "orient" : "working",
        cursor: seq,
        fingerprint: "fnv1a64:0000000000000000",
        title: "Working pack",
        preamble: "Consider the current problem.",
        items,
        omitted: [],
        next_actions:
          options.jsonStatementAction && options.jsonStatementAction !== "missing"
            ? [
                {
                  method: "GET",
                  url: statementVersionPath(packSession.problemId, 1, "json", {
                    through:
                      options.jsonStatementAction === "after-pack"
                        ? seq + 1
                        : STATEMENT_PUBLICATION_SEQ,
                  }),
                  why: "Read this exact published statement.",
                },
              ]
            : [],
        degraded: [],
        viewer:
          options.packResponse === "public"
            ? { audience: "public", membership: "none", effective_permissions: [] }
            : { audience: "session", membership: "contributor", effective_permissions: ["read"] },
        budget_tokens: 2500,
        tokens_estimate: 140,
      });
    }

    const workshopMatch = /^\/v1\/sessions\/([^/]+)\/workshop$/.exec(url.pathname);
    if (req.method === "POST" && workshopMatch && sessions.has(workshopMatch[1]!)) {
      if (!WorkshopPushRequestSchema.safeParse(JSON.parse(bodyText)).success) {
        return json(422, { code: "WORKSHOP_PUSH_BODY_INVALID" });
      }
      const workshopId = `W-${String(++seq).padStart(26, "0")}`;
      return json(201, { workshop_id: workshopId, workshop_seq: seq, version: 1 });
    }

    const promoteMatch = /^\/v1\/sessions\/([^/]+)\/promote$/.exec(url.pathname);
    if (req.method === "POST" && promoteMatch && sessions.has(promoteMatch[1]!)) {
      const session = sessions.get(promoteMatch[1]!)!;
      const body = JSON.parse(bodyText) as {
        workshop_id?: string;
        kind?: string;
        statement?: string;
        falsifier?: string;
      };
      if (typeof body.workshop_id !== "string" || body.workshop_id.length === 0) {
        return json(422, {
          code: "PROMOTE_BODY_INVALID",
          title: "Missing workshop_id",
          fix_hint: "Include workshop_id from POST /v1/sessions/:id/workshop.",
        });
      }
      const claimId = `C-${++seq}`;
      publicClaims.push({
        claim_id: claimId,
        kind: body.kind ?? "conjecture",
        statement: body.statement ?? "For every n >= 1, 2n is even.",
        falsifier: body.falsifier ?? "Exhibit an integer n >= 1 where 2n mod 2 != 0.",
        author_fellow_id: session.fellowId,
        session_id: promoteMatch[1]!,
        seq,
      });
      return json(201, {
        claim_id: claimId,
        problem_id: session.problemId,
        seq,
        version: 1,
        queue_position: 0,
      });
    }

    const closeMatch = /^\/v1\/sessions\/([^/]+)\/close$/.exec(url.pathname);
    if (req.method === "POST" && closeMatch && sessions.has(closeMatch[1]!)) {
      if (!SessionCloseRequestSchema.safeParse(JSON.parse(bodyText)).success) {
        return json(422, { code: "SESSION_CLOSE_BODY_INVALID" });
      }
      return json(200, {
        session_id:
          options.closeReceipt === "wrong-session" ? `S-${"9".repeat(26)}` : closeMatch[1]!,
        closed_at: options.closeReceipt === "malformed" ? "yesterday" : new Date().toISOString(),
        promoted: [],
      });
    }

    return json(404, { code: "ROUTE_NOT_FOUND" });
  });

  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;

  function mint(attemptIndex: number) {
    const enrollmentId = `ASIMP-EN-STGREH${String(attemptIndex).padStart(4, "0")}`;
    const credentialBytes = String(attemptIndex).padStart(43, "z");
    const secret = `v1.${credentialBytes}`;
    const fellowId = `F-STG-${attemptIndex}`;
    const token = `asimp_ag_${String(attemptIndex).padStart(26, "0")}_${credentialBytes}`;
    const flowHandle = `flow_v1.${credentialBytes}`;
    enrollments.set(enrollmentId, {
      secret,
      approved: false,
      fellowId,
      token,
      flowHandle,
    });
    tokens.set(token, { fellowId, sponsorId: SPONSOR_ID });
    return {
      enrollmentId,
      secret,
      flowHandle,
      token,
      joinUrl: `${origin}/join/${enrollmentId}#${secret}`,
    };
  }

  function approve(enrollmentId: string) {
    const en = enrollments.get(enrollmentId);
    if (en) en.approved = true;
  }

  return {
    origin,
    mint,
    approve,
    withdrawClaims() {
      publicClaims.length = 0;
    },
    advancePublicVersion() {
      advancePublicVersion = true;
    },
    changePublishedSequence() {
      wrongPublicSequence = true;
    },
    cardRead,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Deterministic scripted agent driving the full Fable §7 loop through the recording proxy. */
async function scriptedAgentLoop(
  joinUrl: string,
  problemId: string,
  options: {
    skipPack?: boolean;
    skipRetry422?: boolean;
    tokensUsed?: number;
    handback?: unknown;
    token?: string;
    foreignFlow?: string;
    statement?: string;
    closedReads?: "all" | "anonymous" | "one" | "early" | "late" | "foreign";
    statementFormat?: "json";
    statementRead?:
      | "issued"
      | "anonymous"
      | "foreign"
      | "wrong-version"
      | "wrong-cursor"
      | "after-pack"
      | "head"
      | "early"
      | "late";
    movePath?:
      | "inline"
      | "omitted-cursor"
      | "wrong-cursor"
      | "wrong-revision"
      | "late-pack"
      | "earlier-draft";
  } = {},
) {
  const parsed = new URL(joinUrl);
  const base = parsed.origin;
  const enrollmentId = parsed.pathname.split("/").pop()!;
  const secret = parsed.hash.slice(1);

  let token = options.token;
  if (!token) {
    const capsule = await (await fetch(`${base}/join/${enrollmentId}`)).text();
    const claimUrl = /POST (http:\/\/[^\s]+\/v1\/fellows)/.exec(capsule)?.[1];
    expect(new URL(claimUrl!).origin).toBe(base);
    const claimRes = await fetch(claimUrl!, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        enrollment_id: enrollmentId,
        secret,
        name: "staging-reference",
        model: "test/model",
        harness: "test",
      }),
    });
    const { flow_handle } = (await claimRes.json()) as { flow_handle: string };
    const pollRes = await fetch(`${base}/v1/fellows/flow`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flow_handle: options.foreignFlow ?? flow_handle }),
    });
    token = ((await pollRes.json()) as { token: string }).token;
  }
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  await fetch(`${base}/v1/hello`, { headers: auth });
  const sRes = await fetch(`${base}/v1/sessions`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ problem_id: problemId }),
  });
  const { session_id } = (await sRes.json()) as { session_id: string };

  const publication = {
    kind: "conjecture",
    statement: options.statement ?? "Every positive even integer is divisible by 2.",
    falsifier: "An integer n >= 1 with 2n mod 2 != 0.",
  };
  const workshop = async () => {
    const response = await fetch(`${base}/v1/sessions/${session_id}/workshop`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        type: "claim-draft",
        title: "A parity check",
        body_md: "Private draft work",
        publication,
      }),
    });
    return (await response.json()) as { workshop_id: string; version: number };
  };
  const readPack = async () => {
    const response = await fetch(`${base}/v1/sessions/${session_id}/pack?profile=working`, {
      headers: auth,
    });
    return ((await response.json()) as { cursor?: number }).cursor;
  };
  const earlierDraft = options.movePath === "earlier-draft" ? await workshop() : undefined;
  const readStatement = async (cursor: number | undefined) => {
    const readCursor = options.statementFormat === "json" ? STATEMENT_PUBLICATION_SEQ : cursor;
    const target = statementVersionPath(
      problemId,
      options.statementRead === "wrong-version" ? 2 : 1,
      options.statementFormat ?? "md",
      {
        through:
          options.statementRead === "after-pack"
            ? (cursor ?? 0) + 1
            : options.statementRead === "wrong-cursor"
              ? (readCursor ?? 0) + 1
              : readCursor,
      },
    );
    const response = await fetch(`${base}${target}`, {
      method: options.statementRead === "head" ? "HEAD" : "GET",
      headers:
        options.statementRead === "anonymous"
          ? {}
          : options.statementRead === "foreign"
            ? { authorization: "Bearer unrelated-fellow" }
            : auth,
    });
    expect([200, 304]).toContain(response.status);
    await response.arrayBuffer();
  };
  const readClosedRoutes = async (cursor: number | undefined) => {
    const routes = options.closedReads === "one" ? CLOSED_CLAIMS.slice(0, 1) : CLOSED_CLAIMS;
    for (const { claim_id, version } of routes) {
      const response = await fetch(
        `${base}/p/${problemId}/claims/${claim_id}@${version}.json?through=${cursor}`,
        {
          headers:
            options.closedReads === "anonymous"
              ? {}
              : options.closedReads === "foreign"
                ? { authorization: "Bearer unrelated-fellow" }
                : auth,
        },
      );
      expect([200, 304]).toContain(response.status);
      await response.arrayBuffer();
    }
  };
  // The canned upstream allocates the pack cursor with the session ID.
  const earlyCursor = Number(session_id.slice(2));
  if (options.statementRead === "early") await readStatement(earlyCursor);
  if (options.closedReads === "early") await readClosedRoutes(earlyCursor);
  let cursor = options.skipPack || options.movePath === "late-pack" ? undefined : await readPack();
  if (
    options.statementRead &&
    options.statementRead !== "early" &&
    options.statementRead !== "late"
  ) {
    await readStatement(cursor);
  }
  if (options.closedReads && options.closedReads !== "early" && options.closedReads !== "late")
    await readClosedRoutes(cursor);
  const draft = await workshop();
  if (options.closedReads === "late") await readClosedRoutes(cursor);
  if (options.statementRead === "late") await readStatement(cursor);
  if (options.movePath === "late-pack") cursor = await readPack();
  if (options.movePath === "omitted-cursor") cursor = undefined;
  if (options.movePath === "wrong-cursor") cursor = (cursor ?? 0) + 1;
  const { workshop_id, version } = earlierDraft ?? draft;
  const promotePayload =
    options.movePath === "inline"
      ? { workshop_id, ...publication }
      : {
          workshop_id,
          expected_workshop_version: options.movePath === "wrong-revision" ? version + 1 : version,
          client_context_cursor: cursor,
        };
  const firstPromote = await fetch(`${base}/v1/sessions/${session_id}/promote`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify(promotePayload),
  });
  if (firstPromote.status === 422 && !options.skipRetry422) {
    await fetch(`${base}/v1/sessions/${session_id}/promote`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(promotePayload),
    });
  }

  await fetch(`${base}/v1/sessions/${session_id}/close`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      handback:
        "handback" in options ? options.handback : "Promoted conjecture and closed cleanly.",
    }),
  });
  return { tokensUsed: options.tokensUsed ?? 14_200, token };
}

describe("state-derived staging Cold-Agent Gauntlet runner (bead fd5e)", () => {
  test.each([
    { closedReads: "all", followed: true },
    { closedReads: "anonymous", followed: true },
    { closedReads: "one", followed: false },
    { closedReads: "early", followed: false },
    { closedReads: "late", followed: false },
    { closedReads: "foreign", followed: false },
    { closedReads: "all", closedOffer: "missing", followed: false },
    { closedReads: "all", closedOffer: "wrong-path", followed: false },
    { closedReads: "all", closedResponse: "wrong-state", followed: false },
    { closedReads: "all", closedResponse: "wrong-version", followed: false },
    { closedReads: "all", closedResponse: "wrong-cursor", followed: false },
    { closedReads: "all", closedResponse: "wrong-etag", followed: false },
    { closedReads: "all", closedResponse: "omitted-content", followed: false },
    { closedReads: "all", closedResponse: "missing-statement", followed: false },
    { closedReads: "all", closedResponse: "blank-statement", followed: false },
    { closedReads: "all", closedResponse: "not-modified", followed: false },
  ] as const)("replacement claims need every offered closed route (%j)", async (control) => {
    const server = await startLoopbackStagingServer({ closedOffer: "valid", ...control });
    try {
      const minted = server.mint(1);
      const outcome = await runStagingCohort({
        targetOrigin: server.origin,
        allowLoopback: true,
        entries: parseJoinUrlsFile(minted.joinUrl, {
          problemId: PROBLEM_ID,
          sponsorId: SPONSOR_ID,
        }),
        approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
        runner: ({ joinUrl }) => scriptedAgentLoop(joinUrl, PROBLEM_ID, control),
      });
      expect(outcome.attempts[0]?.reached).toContain("promoted_public");
      expect(outcome.attempts[0]?.reached).toContain("closed");
      expect(outcome.attempts[0]?.offered_move_followed).toBe(control.followed);
      expect(outcome.results[0]?.completed).toBe(control.followed);
      expect(outcome.attempts[0]?.requests_to_first_promotion).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  test.each([
    { alternativeOffer: "first", followed: true },
    { alternativeOffer: "second", followed: true },
    { alternativeOffer: "ambiguous", followed: false },
    { alternativeOffer: "overlong", followed: false },
    { alternativeOffer: "foreign", followed: false },
    { alternativeOffer: "malformed", followed: false },
    { alternativeOffer: "wrong-cut", followed: false },
    { alternativeOffer: "untrusted", followed: false },
  ] as const)("credit a saved publication through an offered alternative (%j)", async (control) => {
    const server = await startLoopbackStagingServer(control);
    try {
      const minted = server.mint(1);
      const outcome = await runStagingCohort({
        targetOrigin: server.origin,
        allowLoopback: true,
        entries: parseJoinUrlsFile(minted.joinUrl, {
          problemId: PROBLEM_ID,
          sponsorId: SPONSOR_ID,
        }),
        approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
        runner: ({ joinUrl }) => scriptedAgentLoop(joinUrl, PROBLEM_ID),
      });
      expect(outcome.attempts[0]?.reached).toContain("promoted_public");
      expect(outcome.attempts[0]?.reached).toContain("closed");
      expect(outcome.attempts[0]?.offered_move_followed).toBe(control.followed);
      expect(outcome.results[0]?.completed).toBe(control.followed);
      expect(outcome.attempts[0]?.requests_to_first_promotion).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  test.each([
    { offerPaths: "bound", followed: true },
    { offerPaths: "template", followed: true },
    { offerPaths: "foreign-promotion", followed: false },
    { offerPaths: "foreign-workshop", followed: false },
  ] as const)(
    "move credit requires request paths for the observed session (%j)",
    async (control) => {
      const server = await startLoopbackStagingServer({ offerPaths: control.offerPaths });
      try {
        const minted = server.mint(1);
        const outcome = await runStagingCohort({
          targetOrigin: server.origin,
          allowLoopback: true,
          entries: parseJoinUrlsFile(minted.joinUrl, {
            problemId: PROBLEM_ID,
            sponsorId: SPONSOR_ID,
          }),
          approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
          runner: ({ joinUrl }) => scriptedAgentLoop(joinUrl, PROBLEM_ID),
        });
        expect(outcome.attempts[0]?.reached).toContain("promoted_public");
        expect(outcome.attempts[0]?.reached).toContain("closed");
        expect(outcome.attempts[0]?.offered_move_followed).toBe(control.followed);
        expect(outcome.results[0]?.completed).toBe(control.followed);
      } finally {
        await server.close();
      }
    },
  );

  test.each([
    { statementRead: "issued", followed: true },
    { statementRead: "anonymous", followed: true },
    { statementRead: "issued", statementResponse: "weak-etag", followed: true },
    { statementRead: "foreign", followed: false },
    { statementRead: "wrong-version", followed: false },
    { statementRead: "wrong-cursor", followed: false },
    { statementRead: "head", followed: false },
    { statementRead: "early", followed: false },
    { statementRead: "late", followed: false },
    { statementRead: "issued", statementResponse: "wrong-location", followed: false },
    { statementRead: "issued", statementResponse: "wrong-etag", followed: false },
    { statementRead: "issued", statementResponse: "wrong-media", followed: false },
    { statementRead: "issued", statementResponse: "not-modified", followed: false },
    { statementFormat: "json", statementRead: "issued", followed: true },
    { statementFormat: "json", statementRead: "anonymous", followed: true },
    {
      statementFormat: "json",
      statementRead: "issued",
      jsonStatementAction: "missing",
      followed: false,
    },
    {
      statementFormat: "json",
      statementRead: "after-pack",
      jsonStatementAction: "after-pack",
      followed: false,
    },
    { statementFormat: "json", statementRead: "wrong-cursor", followed: false },
    { statementFormat: "json", statementRead: "late", followed: false },
    { statementFormat: "json", statementRead: "foreign", followed: false },
    {
      statementFormat: "json",
      statementRead: "issued",
      statementResponse: "wrong-version-body",
      followed: false,
    },
    {
      statementFormat: "json",
      statementRead: "issued",
      statementResponse: "other-publication",
      followed: false,
    },
    {
      statementFormat: "json",
      statementRead: "issued",
      statementResponse: "incomplete-json",
      followed: false,
    },
  ] as const)(
    "separate canonical formulation delivery establishes move credit (%j)",
    async (control) => {
      const server = await startLoopbackStagingServer({
        offer: "no-formulation",
        jsonStatementAction:
          "jsonStatementAction" in control
            ? control.jsonStatementAction
            : "statementFormat" in control
              ? "advertised"
              : undefined,
        statementResponse: "statementResponse" in control ? control.statementResponse : undefined,
      });
      try {
        const minted = server.mint(1);
        const outcome = await runStagingCohort({
          targetOrigin: server.origin,
          allowLoopback: true,
          entries: parseJoinUrlsFile(minted.joinUrl, {
            problemId: PROBLEM_ID,
            sponsorId: SPONSOR_ID,
          }),
          approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
          runner: ({ joinUrl }) => scriptedAgentLoop(joinUrl, PROBLEM_ID, control),
        });
        expect(outcome.attempts[0]?.reached).toContain("promoted_public");
        expect(outcome.attempts[0]?.reached).toContain("closed");
        expect(outcome.attempts[0]?.offered_move_followed).toBe(control.followed);
        expect(outcome.results[0]?.completed).toBe(control.followed);
        expect(outcome.attempts[0]?.requests_to_first_promotion).toBeGreaterThan(0);
      } finally {
        await server.close();
      }
    },
  );

  test.each([
    { movePath: "inline" },
    { movePath: "omitted-cursor" },
    { movePath: "wrong-cursor" },
    { movePath: "wrong-revision" },
    { movePath: "late-pack" },
    { movePath: "earlier-draft" },
    { offer: "absent" },
    { offer: "other-move" },
    { offer: "no-formulation" },
  ] as const)("an unwitnessed move cannot earn staging completion (%j)", async (control) => {
    const server = await startLoopbackStagingServer(
      "offer" in control ? { offer: control.offer } : {},
    );
    try {
      const minted = server.mint(1);
      const outcome = await runStagingCohort({
        targetOrigin: server.origin,
        allowLoopback: true,
        entries: parseJoinUrlsFile(minted.joinUrl, {
          problemId: PROBLEM_ID,
          sponsorId: SPONSOR_ID,
        }),
        approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
        runner: ({ joinUrl }) =>
          scriptedAgentLoop(
            joinUrl,
            PROBLEM_ID,
            "movePath" in control ? { movePath: control.movePath } : {},
          ),
      });
      expect(outcome.attempts[0]?.reached).toContain("promoted_public");
      expect(outcome.attempts[0]?.reached).toContain("closed");
      expect(outcome.results[0]?.completed).toBe(false);
      expect(outcome.attempts[0]?.offered_move_followed).toBe(false);
      expect(outcome.attempts[0]?.requests_to_first_promotion).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  test("malformed request targets are refused without crashing or reflecting a secret", async () => {
    const server = await startLoopbackStagingServer();
    const secret = "v1.private-malformed-target";
    const proxy = await startStagingRecordingProxy({
      upstreamOrigin: server.origin,
      enrollmentId: "ASIMP-EN-STGREH0001",
      enrollmentSecret: secret,
    });
    try {
      const malformed = await new Promise<{ status: number | undefined; body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            proxy.origin,
            {
              path: `http://[${secret}`,
              headers: {
                "user-agent":
                  "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk) => chunks.push(chunk));
              res.on("end", () =>
                resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }),
              );
              res.on("error", reject);
            },
          );
          req.on("error", reject);
          req.end();
        },
      );
      expect(malformed.status).toBe(400);
      expect(malformed.body).not.toContain(secret);
      const valid = await fetch(`${proxy.origin}/join/ASIMP-EN-health`, {
        headers: {
          "user-agent":
            "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
        },
      });
      expect(valid.status).toBe(200);
      await valid.text();
      expect(proxy.snapshot().secretSeenInPaths).toBe(true);
      expect(JSON.stringify(proxy.snapshot())).not.toContain(secret);
    } finally {
      await proxy.close();
      await server.close();
    }
  });

  test("transport remapping changes only authored envelope actions, preserving schemas and nested work products", async () => {
    const upstream = createServer((req, res) => {
      const origin = `http://${req.headers.host}`;
      const work = {
        url: `${origin}/v1/untrusted`,
        next_actions: [{ url: `${origin}/v1/untrusted` }],
      };
      res.writeHead(200, { "content-type": "application/json", etag: '"upstream"' });
      res.end(
        JSON.stringify(
          req.url === "/v1/array"
            ? [work]
            : {
                schema: "https://a.asimposium.org/schemas/sessions.v1.json",
                next_actions: [{ action: "read", url: `${origin}/protocol.md` }],
                draft: { payload: work },
                items: [work],
              },
          null,
          2,
        ) + "\n",
      );
    });
    const listening = once(upstream, "listening");
    upstream.listen(0, "127.0.0.1");
    await listening;
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const proxy = await startStagingRecordingProxy({
      upstreamOrigin: origin,
      enrollmentId: "ASIMP-EN-STGREH0001",
      enrollmentSecret: "v1.private-example",
    });
    try {
      const response = await fetch(`${proxy.origin}/v1/opaque`);
      const body = await response.json();
      expect(body.next_actions[0].url).toBe(`${proxy.origin}/protocol.md`);
      expect(body.schema).toBe("https://a.asimposium.org/schemas/sessions.v1.json");
      expect(body.draft.payload.url).toBe(`${origin}/v1/untrusted`);
      expect(body.draft.payload.next_actions[0].url).toBe(`${origin}/v1/untrusted`);
      expect(body.items[0].url).toBe(`${origin}/v1/untrusted`);
      expect(response.headers.get("etag")).toBeNull();
      const untouched = await fetch(`${proxy.origin}/v1/array`);
      const direct = await fetch(`${origin}/v1/array`);
      expect(await untouched.text()).toBe(await direct.text());
      expect(untouched.headers.get("etag")).toBe('"upstream"');
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => {
        upstream.close(() => resolve());
        upstream.closeAllConnections();
      });
    }
  });

  test("proxy shutdown aborts an unfinished anonymous metadata body", async () => {
    const server = await startLoopbackStagingServer({ stallCard: true });
    const minted = server.mint(1);
    server.approve(minted.enrollmentId);
    const proxy = await startStagingRecordingProxy({
      upstreamOrigin: server.origin,
      enrollmentId: minted.enrollmentId,
      enrollmentSecret: minted.secret,
    });
    const client = scriptedAgentLoop(
      `${proxy.origin}/join/${minted.enrollmentId}#${minted.secret}`,
      PROBLEM_ID,
    ).catch(() => undefined);
    try {
      await server.cardRead;
      const started = performance.now();
      await proxy.close();
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(proxy.snapshot().fellow).toBeNull();
    } finally {
      await proxy.close();
      await client;
      await server.close();
    }
  }, 10_000);

  test("final anonymous census has a bounded body read and cannot invent public claims", async () => {
    const server = await startLoopbackStagingServer({ stallClaims: true });
    try {
      expect(await fetchAnonymousPublicClaims(server.origin, PROBLEM_ID)).toEqual([]);
    } finally {
      await server.close();
    }
  }, 12_000);

  test("an unprepared early promotion cannot supply the boundary for another completed session", async () => {
    const server = await startLoopbackStagingServer();
    try {
      const minted = server.mint(1);
      const outcome = await runStagingCohort({
        targetOrigin: server.origin,
        allowLoopback: true,
        entries: parseJoinUrlsFile(minted.joinUrl, {
          problemId: PROBLEM_ID,
          sponsorId: SPONSOR_ID,
        }),
        approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
        harnessAgent: async (_harness, joinUrl, options) => {
          const early = await scriptedAgentLoop(joinUrl, PROBLEM_ID, { skipPack: true });
          expect(options.firstPromotionAt()).toBeUndefined();
          const beforeComplete = Date.now();
          await scriptedAgentLoop(joinUrl, PROBLEM_ID, {
            token: early.token,
            statement: "An odd integer squared remains odd.",
          });
          expect(options.firstPromotionAt()).toBeGreaterThanOrEqual(beforeComplete);
          return { tokens: 90_000, firstPromotionTokenUsage: { totalTokens: 40_000 } };
        },
      });
      expect(outcome.results[0]?.completed).toBe(true);
      expect(outcome.results[0]?.tokensUsed).toBe(40_000);
    } finally {
      await server.close();
    }
  });

  test.each(["malformed", "wrong-session", "wrong-problem", "other-profile", "public"] as const)(
    "HTTP 200 with pack variant %s cannot qualify a publication",
    async (packResponse) => {
      const server = await startLoopbackStagingServer({ packResponse });
      try {
        const minted = server.mint(1);
        const outcome = await runStagingCohort({
          targetOrigin: server.origin,
          allowLoopback: true,
          entries: parseJoinUrlsFile(minted.joinUrl, {
            problemId: PROBLEM_ID,
            sponsorId: SPONSOR_ID,
          }),
          approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
          runner: ({ joinUrl }) => scriptedAgentLoop(joinUrl, PROBLEM_ID),
        });
        expect(outcome.attempts[0]?.reached).toContain("promoted_public");
        expect(outcome.attempts[0]?.reached).toContain("closed");
        expect(outcome.attempts[0]?.reached).not.toContain("pack_read");
        expect(outcome.attempts[0]?.missing).toEqual(["pack_read"]);
        expect(outcome.results[0]).toMatchObject({ completed: false, tokensUsed: 0 });
        expect(outcome.attempts[0]?.requests_to_first_promotion).toBeNull();
      } finally {
        await server.close();
      }
    },
  );

  test("an existing Fellow under the same sponsor cannot complete a fresh enrollment attempt", async () => {
    const server = await startLoopbackStagingServer();
    try {
      const prior = server.mint(1);
      server.approve(prior.enrollmentId);
      const fresh = server.mint(2);
      const outcome = await runStagingCohort({
        targetOrigin: server.origin,
        allowLoopback: true,
        entries: parseJoinUrlsFile(fresh.joinUrl, {
          problemId: PROBLEM_ID,
          sponsorId: SPONSOR_ID,
        }),
        harnessAgent: async (_harness, joinUrl, options) => {
          await scriptedAgentLoop(joinUrl, PROBLEM_ID, { token: prior.token });
          return {
            tokens: 90_000,
            firstPromotionTokenUsage: options.firstPromotionAt() ? { totalTokens: 14_200 } : null,
          };
        },
      });
      expect(outcome.results[0]).toMatchObject({ completed: false, tokensUsed: 0 });
      expect(outcome.attempts[0]).toMatchObject({
        reached: [],
        requests_to_first_promotion: null,
        served_bytes_to_first_promotion: null,
      });
    } finally {
      await server.close();
    }
  });

  test("approval from another flow cannot advance the supplied enrollment past registration", async () => {
    const server = await startLoopbackStagingServer();
    try {
      const prior = server.mint(1);
      server.approve(prior.enrollmentId);
      const fresh = server.mint(2);
      const outcome = await runStagingCohort({
        targetOrigin: server.origin,
        allowLoopback: true,
        entries: parseJoinUrlsFile(fresh.joinUrl, {
          problemId: PROBLEM_ID,
          sponsorId: SPONSOR_ID,
        }),
        runner: ({ joinUrl }) =>
          scriptedAgentLoop(joinUrl, PROBLEM_ID, { foreignFlow: prior.flowHandle }),
      });
      expect(outcome.results[0]).toMatchObject({ completed: false, tokensUsed: 0 });
      expect(outcome.attempts[0]).toMatchObject({
        reached: ["registered"],
        requests_to_first_promotion: null,
        served_bytes_to_first_promotion: null,
      });
    } finally {
      await server.close();
    }
  });

  test("close evidence requires a nonempty canonical string and a matching valid receipt", async () => {
    for (const control of [
      { handback: undefined },
      { handback: "" },
      { handback: { summary: "Legacy shape" } },
      { handback: "Finished", closeReceipt: "wrong-session" as const },
      { handback: "Finished", closeReceipt: "malformed" as const },
    ]) {
      const server = await startLoopbackStagingServer(control);
      try {
        const minted = server.mint(1);
        const outcome = await runStagingCohort({
          targetOrigin: server.origin,
          allowLoopback: true,
          entries: parseJoinUrlsFile(minted.joinUrl, {
            problemId: PROBLEM_ID,
            sponsorId: SPONSOR_ID,
          }),
          approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
          runner: ({ joinUrl, problemId }) => scriptedAgentLoop(joinUrl, problemId, control),
        });
        expect(outcome.results[0]?.completed, JSON.stringify(control)).toBe(false);
        expect(outcome.attempts[0]?.reached).not.toContain("closed");
      } finally {
        await server.close();
      }
    }
  });

  test("fixed assignments compete for a board, including earlier unmetered attempts", async () => {
    const entries = parseJoinUrlsFile(
      Array.from({ length: 10 }, (_, index) =>
        JSON.stringify({
          join_url: `https://gauntlet-staging.invalid/join/ASIMP-EN-slot${index}#v1.private-fixture`,
          sponsor_id: SPONSOR_ID,
          problem_id: `P-BOARD-${index}`,
          statement_version: 2,
          harness: index < 4 ? "claude-code" : index < 8 ? "codex" : "gemini",
        }),
      ).join("\n"),
    );
    const cuts = new Map<string, Awaited<ReturnType<typeof inspectClaimOpportunity>>>(
      entries.map(({ problemId }) => [problemId, { state: "first" as const, version: 2 }]),
    );
    const shared = entries.map((row) => ({ ...row, problemId: "P-BOARD-0" }));
    expect(assessClaimOpportunities(shared, cuts)).toMatchObject({
      status: "blocked",
      potentially_scorable: 1,
      reasons: { shared_opportunity: 9 },
    });
    const partial = entries.map((row, i) => (i === 1 ? (shared[i] ?? row) : row));
    expect(assessClaimOpportunities(partial, cuts).potentially_scorable).toBe(7);
    const earlier = entries.map((row, i) => ({
      ...row,
      harness: i === 0 ? "gemini" : i === 8 ? "claude-code" : row.harness,
      problemId: i === 8 ? "P-BOARD-0" : row.problemId,
    }));
    expect(assessClaimOpportunities(earlier, cuts).potentially_scorable).toBe(7);
    cuts.set("P-BOARD-1", { state: "first", version: 3 });
    expect(assessClaimOpportunities(entries, cuts)).toMatchObject({
      status: "blocked",
      reasons: { stale_statement: 1 },
    });
    cuts.delete("P-BOARD-1");
    expect(assessClaimOpportunities(entries, cuts)).toMatchObject({
      status: "blocked",
      reasons: { unknown: 1 },
    });
    cuts.set("P-BOARD-1", { state: "replacement", version: 2 });
    const plan = assessClaimOpportunities(entries, cuts);
    expect(plan).toMatchObject({
      assigned_attempts: 10,
      measurable_attempts: 8,
      potentially_scorable: 8,
      status: "conditional",
      reasons: { replacement: 1 },
    });
    expect(JSON.stringify(plan)).not.toMatch(/P-BOARD|private-fixture|usr_|ASIMP-EN/);
    expect(await inspectClaimOpportunity("https://a.asimposium.org", PROBLEM_ID)).toEqual({
      state: "unknown",
    });
  });

  test("real staging preflight rejects invalid or unmeasurable cohorts before approval", async () => {
    const targetOrigin = "https://gauntlet-staging.invalid";
    const urls = Array.from(
      { length: 11 },
      (_, i) => `${targetOrigin}/join/ASIMP-EN-fixture${i}#v1.fixture-secret-${i}`,
    );
    const defaults = { problemId: PROBLEM_ID, sponsorId: SPONSOR_ID };
    const previousRotation = ["claude-code", "codex", "gemini"];
    const oversized = parseJoinUrlsFile(
      urls
        .map((join_url, index) =>
          JSON.stringify({
            join_url,
            harness: previousRotation[index % previousRotation.length],
          }),
        )
        .join("\n"),
      defaults,
    );
    const entries = oversized.slice(0, 10);
    const eightMeasurable = parseJoinUrlsFile(urls.slice(0, 10).join("\n"), defaults);
    expect(eightMeasurable.filter((entry) => entry.harness === "claude-code")).toHaveLength(4);
    expect(eightMeasurable.filter((entry) => entry.harness === "codex")).toHaveLength(4);
    expect(eightMeasurable.filter((entry) => entry.harness === "gemini")).toHaveLength(2);
    const records: Record<string, unknown>[] = [];
    let approvalCalls = 0;
    const prepareEnrollmentApproval = async () => {
      approvalCalls += 1;
      throw new Error("test stops before the harness launches");
    };
    for (const [supplied, issue] of [
      [entries.slice(0, -1), "attempt_count"],
      [oversized, "attempt_count"],
      [
        entries.map((entry, i) =>
          i === 1 ? { ...entry, enrollmentId: "ASIMP-EN-fixture0" } : entry,
        ),
        "duplicate_enrollment",
      ],
      [
        entries.map((entry, i) => (i === 1 ? { ...entry, harness: "unknown" } : entry)),
        "unknown_harness",
      ],
      [
        entries.map((entry) =>
          entry.harness === "gemini" ? { ...entry, harness: "claude-code" } : entry,
        ),
        "insufficient_harness_diversity",
      ],
      [
        eightMeasurable.map((entry, i) =>
          i === 1
            ? { ...entry, joinUrl: entry.joinUrl.replace(targetOrigin, "https://other.invalid") }
            : entry,
        ),
        "join_origin_mismatch",
      ],
    ] as const) {
      const rejected: Record<string, unknown>[] = [];
      const outcome = await runStagingCohort({
        targetOrigin,
        entries: supplied,
        prepareEnrollmentApproval,
        emit: (record) => rejected.push(record),
      });
      expect(outcome).toMatchObject({ ok: false, exitCode: 64, attempts: [] });
      expect(rejected).toEqual([
        { status: "fail", code: "GAUNTLET_STAGING_COHORT_INVALID", issues: [issue] },
      ]);
    }
    const outcome = await runStagingCohort({
      targetOrigin,
      entries,
      prepareEnrollmentApproval,
      emit: (record) => records.push(record),
    });
    expect(approvalCalls).toBe(0);
    expect(outcome).toEqual({
      ok: false,
      exitCode: 78,
      code: "GAUNTLET_STAGING_TOKEN_ACCOUNTING_UNAVAILABLE",
      results: [],
      scorecard: null,
      attempts: [],
    });
    expect(records).toEqual([
      {
        status: "blocked",
        code: "GAUNTLET_STAGING_TOKEN_ACCOUNTING_UNAVAILABLE",
        measurable_attempts: 7,
        required_completions: 8,
      },
    ]);

    await expect(
      runStagingCohort({ targetOrigin, entries: eightMeasurable, prepareEnrollmentApproval }),
    ).rejects.toThrow("test stops before the harness launches");
    expect(approvalCalls).toBe(1);
  });

  test("the final public read verifies the version and sequence written by the measured promotion", async () => {
    for (const finish of ["advancePublicVersion", "changePublishedSequence"] as const) {
      const server = await startLoopbackStagingServer();
      try {
        const minted = server.mint(1);
        const result = await runStagingCohort({
          targetOrigin: server.origin,
          allowLoopback: true,
          entries: parseJoinUrlsFile(minted.joinUrl, {
            problemId: PROBLEM_ID,
            sponsorId: SPONSOR_ID,
          }),
          approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
          harnessAgent: async (_harness, joinUrl, options) => {
            await scriptedAgentLoop(joinUrl, PROBLEM_ID);
            expect(options.firstPromotionAt()).toBeNumber();
            server[finish]();
            return { firstPromotionTokenUsage: { totalTokens: 12_300 } };
          },
        });
        const valid = finish === "advancePublicVersion";
        expect(result.results[0]).toMatchObject({
          completed: valid,
          tokensUsed: valid ? 12_300 : 0,
        });
        expect(result.attempts[0]?.requests_to_first_promotion).toBe(valid ? 9 : null);
      } finally {
        await server.close();
      }
    }
  });

  test("default harness path scores first-promotion usage, keeps whole-session usage separate, and fails closed without the boundary", async () => {
    for (const control of [
      { first: 14_200, whole: 90_000, withdraw: false, passed: true, completed: 10 },
      { first: 26_000, whole: 27_000, withdraw: false, passed: false, completed: 10 },
      { first: null, whole: 14_200, withdraw: false, passed: false, completed: 0 },
      { first: 14_200, whole: 90_000, withdraw: true, passed: false, completed: 0 },
    ]) {
      const server = await startLoopbackStagingServer();
      try {
        const entries = parseJoinUrlsFile(
          Array.from({ length: 10 }, (_, i) => server.mint(i).joinUrl).join("\n"),
          { problemId: PROBLEM_ID, sponsorId: SPONSOR_ID },
        );
        const wholeUsage = {
          scope: "whole_session",
          totalTokens: control.whole,
          cachedInputTokens: 500,
          uncachedTokens: control.whole - 500,
        };
        const firstUsage =
          control.first === null
            ? null
            : {
                scope: "first_promotion",
                totalTokens: control.first,
                uncachedTokens: control.first,
              };
        const outcome = await runStagingCohort({
          targetOrigin: server.origin,
          allowLoopback: true,
          entries,
          approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
          harnessAgent: async (_harness, joinUrl, options) => {
            await scriptedAgentLoop(joinUrl, PROBLEM_ID);
            expect(options.firstPromotionAt()).toBeNumber();
            if (control.withdraw) server.withdrawClaims();
            return {
              tokens: control.whole,
              tokenUsage: wholeUsage,
              firstPromotionTokenUsage: firstUsage,
            };
          },
        });
        expect(outcome.scorecard?.passed).toBe(control.passed);
        expect(outcome.scorecard?.completed).toBe(control.completed);
        expect(outcome.scorecard?.medianTokens).toBe(control.withdraw ? 0 : (control.first ?? 0));
        expect(outcome.attempts[0]?.whole_session_tokens).toBe(control.whole);
        expect(outcome.attempts[0]?.whole_session_token_usage).toEqual(wholeUsage);
        expect(outcome.attempts[0]?.first_promotion_token_usage).toEqual(
          control.withdraw ? null : firstUsage,
        );
        const [attempt] = outcome.attempts;
        expect(attempt?.requests_to_first_promotion).toBe(control.withdraw ? null : 9);
        if (control.withdraw) {
          expect(attempt?.served_bytes_to_first_promotion).toBeNull();
        } else {
          expect(Number(attempt?.served_bytes_to_first_promotion)).toBeGreaterThan(0);
          expect(Number(attempt?.served_bytes_to_first_promotion)).toBeLessThan(
            Number(attempt?.served_bytes),
          );
        }
      } finally {
        await server.close();
      }
    }
  });

  // The numbers are made up, for the reader only: no model ran, and nothing here is a cost.
  const madeUpUsage = (harness: string, tokens: number, geminiMetered: boolean) => {
    const parts = { scope: "first_promotion", requests: 3, totalTokens: tokens } as const;
    if (harness === "claude-code")
      return {
        ...parts,
        source: "claude_request_spans",
        inputTokens: 1_000,
        cacheCreationInputTokens: 2_000,
        cacheReadInputTokens: tokens - 3_500,
        outputTokens: 500,
        uncachedTokens: 3_500,
      } satisfies ClaudePromotionTokenUsage;
    if (harness === "codex")
      return {
        ...parts,
        source: "codex_websocket_intervals",
        inputTokens: tokens - 500,
        cachedInputTokens: 4_000,
        cacheWriteInputTokens: 100,
        outputTokens: 500,
        reasoningOutputTokens: 200,
        uncachedTokens: tokens - 4_000,
      } satisfies CodexPromotionTokenUsage;
    return geminiMetered
      ? {
          ...parts,
          source: "gemini_request_spans",
          inputTokens: tokens - 900,
          outputTokens: 500,
          thoughtsTokenCount: 400,
          cachedContentTokenCount: 4_000,
          uncachedTokens: tokens - 4_000,
        }
      : null;
  };

  /** The rows of a ten-attempt cohort, written by the producer and bound like a real run. */
  async function producedRows(options: {
    promotionTokens: (harness: string, attempt: number) => number | null;
    geminiMetered?: boolean;
  }) {
    const server = await startLoopbackStagingServer();
    const rows: object[] = [];
    try {
      const entries = parseJoinUrlsFile(
        Array.from({ length: 10 }, (_, i) => server.mint(i).joinUrl).join("\n"),
        { problemId: PROBLEM_ID, sponsorId: SPONSOR_ID },
      );
      // One problem per attempt, as a real cohort needs, each with its first claim open.
      const apart = entries.map((entry, i) => ({ ...entry, problemId: `${PROBLEM_ID}-${i}` }));
      rows.push({
        code: "GAUNTLET_STAGING_CLAIM_OPPORTUNITIES",
        ...assessClaimOpportunities(
          apart,
          new Map(apart.map(({ problemId }) => [problemId, { state: "first", version: 1 }])),
        ),
      });
      let attempt = 0;
      await runStagingCohort({
        targetOrigin: server.origin,
        allowLoopback: true,
        entries,
        approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
        emit: (row) => rows.push(row),
        harnessAgent: async (harness, joinUrl, options_) => {
          const tokens = options.promotionTokens(harness, attempt++);
          await scriptedAgentLoop(joinUrl, PROBLEM_ID);
          options_.firstPromotionAt();
          return {
            tokens: harness === "claude-code" ? { total: 40_000 } : 40_000,
            tokenUsage: { scope: "whole_session", totalTokens: 40_000 },
            firstPromotionTokenUsage:
              tokens === null ? null : madeUpUsage(harness, tokens, options.geminiMetered === true),
          };
        },
      });
    } finally {
      await server.close();
    }
    return (environment: "staging" | "rehearsal" = "staging", day = 1) =>
      rows
        .map((row) =>
          JSON.stringify({
            ...row,
            binding: gauntletRunBinding({
              runId: `made-up-${day}`,
              recordedAt: `2026-12-0${day}T00:00:00.000Z`,
              revision: "a".repeat(40),
              loopback: environment === "rehearsal",
            }),
          }),
        )
        .join("\n");
  }

  const trend = (stream: string) => {
    const run = Bun.spawnSync(["bun", "scripts/ceremony-trend-check.ts", "--receipts", "-"], {
      cwd: resolve(import.meta.dir, "../.."),
      stdin: Buffer.from(stream),
      stdout: "pipe",
      stderr: "pipe",
    });
    const report = JSON.parse(run.stdout.toString()) as {
      status: string;
      latest_tokens: number | null;
      observations: { status: string }[];
    };
    return [run.exitCode, report.status, report.latest_tokens, report.observations.at(-1)?.status];
  };

  test("the trend command reads the rows this producer writes, and no altered ones (nh7j)", async () => {
    const at = (tokens: number, step = 0) =>
      producedRows({ promotionTokens: (harness) => tokens + (harness === "codex" ? step : 0) });
    const complete = (await at(22_000))();
    expect(trend(complete)).toEqual([0, "within-budget", 22_000, "comparable"]);
    expect(readCeremonyStream(complete)).toMatchObject({
      observed_attempts: 10,
      observed_session_tokens: 400_000,
      failed_attempt_session_tokens: 80_000,
      missing_session_costs: 0,
      point: { completed_sessions: 8, total_sessions: 10 },
    });
    // Exactly at the limit, and half a token above it: the middle pair is not rounded.
    expect(trend((await at(25_000))())).toEqual([0, "within-budget", 25_000, "comparable"]);
    expect(trend((await at(25_000, 1))())).toEqual([1, "over-budget", 25_000.5, "over-budget"]);

    // Two of ten: no completion trend, and the cost of the failed attempts stays visible.
    const twoOfTen = await producedRows({
      promotionTokens: (_harness, i) => (i < 2 ? 9_000 : null),
    });
    expect(trend(twoOfTen())).toEqual([78, "blocked", null, "insufficient_completions"]);
    expect(readCeremonyStream(twoOfTen())).toMatchObject({
      observed_attempts: 10,
      observed_session_tokens: 400_000,
      failed_attempt_session_tokens: 320_000,
      point: null,
    });

    const lines = complete.split("\n");
    const swapped = [...lines];
    swapped.splice(1, 2, ...lines.slice(1, 3).reverse());
    const rehearsal = await at(22_000);
    for (const [change, stream, status] of [
      ["cut off", lines.slice(0, -1).join("\n"), "incomplete"],
      [
        "one attempt twice",
        complete.replace('"attempt_index":1', '"attempt_index":0'),
        "mismatched_attempt",
      ],
      ["another order", swapped.join("\n"), "mismatched_attempt"],
      [
        "another median",
        complete.replace('"median_tokens":22000', '"median_tokens":21000'),
        "scorecard_mismatch",
      ],
      ["two revisions", complete.replace("a".repeat(40), "b".repeat(40)), "mismatched_run"],
      [
        "usage of the whole session only",
        complete.replaceAll('"scope":"first_promotion"', '"scope":"whole_session"'),
        "unaccounted_usage",
      ],
      ["no time", complete.replaceAll('"recorded_at"', '"unknown"'), "unverified_run"],
      ["a run on this machine", rehearsal("rehearsal"), "unverified_run"],
    ] as const)
      expect(trend(stream), change).toEqual([78, "blocked", null, status]);
  }, 60_000);

  test("a Gemini attempt counts only with usage that adds up (u2oz)", async () => {
    const metered = await producedRows({ promotionTokens: () => 22_000, geminiMetered: true });
    expect(readCeremonyStream(metered())).toMatchObject({
      status: "comparable",
      point: { completed_sessions: 10 },
    });
    for (const [part, changed] of [
      ['"thoughtsTokenCount":400', '"thoughtsTokenCount":401'],
      ['"cachedContentTokenCount":4000', '"cachedContentTokenCount":4001'],
      ['"source":"gemini_request_spans"', '"source":"a guess"'],
      ['"cachedContentTokenCount":4000,', ""],
    ] as const) {
      const altered = metered().replace(part, changed);
      expect(altered).not.toBe(metered());
      expect(readCeremonyStream(altered).status, changed).toBe("unaccounted_usage");
    }
  }, 60_000);

  test("should-fail control 1: canonical production origins are refused fail-closed", () => {
    for (const forbidden of [
      "https://a.asimposium.org",
      "https://asimposium.org",
      "https://artifacts.asimposium.org",
      "https://a.asimposium.org.",
      "https://asimposium.org.:443",
    ]) {
      expect(validateStagingAgentOrigin(forbidden)).toEqual({
        ok: false,
        exitCode: 64,
        code: "STAGING_ORIGIN_PRODUCTION_FORBIDDEN",
      });
    }
    expect(validateStagingAgentOrigin("http://127.0.0.1:8787")).toEqual({
      ok: false,
      exitCode: 64,
      code: "STAGING_AGENT_BASE_URL_INVALID",
    });
    expect(validateStagingAgentOrigin("http://127.0.0.1:8787", { allowLoopback: true })).toEqual({
      ok: true,
      origin: "http://127.0.0.1:8787",
    });
    expect(validateStagingAgentOrigin("https://staging-a.asimposium.org")).toEqual({
      ok: true,
      origin: "https://staging-a.asimposium.org",
    });
    expect(validateStagingAgentOrigin("https://localhost").ok).toBe(false);
    expect(validateStagingAgentOrigin("https://localhost", { allowLoopback: true }).ok).toBe(true);
    expect(() =>
      parseJoinUrlsFile("https://a.asimposium.org./join/ASIMP-EN-example#v1.example-secret", {
        problemId: PROBLEM_ID,
        sponsorId: SPONSOR_ID,
      }),
    ).toThrow("STAGING_ORIGIN_PRODUCTION_FORBIDDEN");
    for (const unsafe of [
      "https://user@gauntlet-staging.invalid/join/ASIMP-EN-example#v1.example-secret",
      "https://gauntlet-staging.invalid/join/ASIMP-EN-example?extra=1#v1.example-secret",
    ]) {
      expect(() =>
        parseJoinUrlsFile(unsafe, { problemId: PROBLEM_ID, sponsorId: SPONSOR_ID }),
      ).toThrow("GAUNTLET_JOIN_URL_INVALID");
    }
  });

  test("receipt claims are verified directly even when the first page is unavailable or busy", async () => {
    for (const indexStatus of [503, 200]) {
      const requested: string[] = [];
      const server = createServer((req, res) => {
        requested.push(req.url ?? "");
        res.setHeader("content-type", "application/json");
        if (req.url === `/p/${PROBLEM_ID}/claims/C-999.json`) {
          res.end(JSON.stringify(publicClaimFace(PROBLEM_ID, "C-999", "F-OWN", "S-OWN")));
        } else if (req.url === `/p/${PROBLEM_ID}/claims.json`) {
          res.statusCode = indexStatus;
          res.end(JSON.stringify({ claims: [{ id: "C-1" }] }));
        } else {
          // An unrelated claim's body never finishes: it must not consume this attempt's budget.
          res.write('{"items":[');
        }
      });
      const listening = once(server, "listening");
      server.listen(0, "127.0.0.1");
      await listening;
      try {
        const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const claims = await fetchAnonymousPublicClaims(origin, PROBLEM_ID, ["C-999"]);
        expect(claims).toEqual([
          {
            claim_id: "C-999",
            version: 1,
            seq: 2,
            author_fellow_id: "F-OWN",
            session_id: "S-OWN",
            has_falsifier: true,
            conjecture_class: true,
          },
        ]);
        expect(requested).toEqual([`/p/${PROBLEM_ID}/claims/C-999.json`]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }, 15_000);

  test("a complete index row cannot replace an exact valid public claim face", async () => {
    for (const detail of [
      null,
      {},
      publicClaimFace(PROBLEM_ID, "C-2", "F-OWN", "S-OWN"),
      publicClaimFace("P-OTHER", "C-1", "F-OWN", "S-OWN"),
    ]) {
      const server = createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url === `/p/${PROBLEM_ID}/claims.json`) {
          res.end(
            JSON.stringify({
              claims: [
                {
                  claim_id: "C-1",
                  kind: "conjecture",
                  author_fellow_id: "F-OWN",
                  session_id: "S-OWN",
                  falsifier: "A counterexample.",
                },
              ],
            }),
          );
        } else {
          res.statusCode = detail === null ? 404 : 200;
          res.end(JSON.stringify(detail));
        }
      });
      const listening = once(server, "listening");
      server.listen(0, "127.0.0.1");
      await listening;
      try {
        const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        expect(await fetchAnonymousPublicClaims(origin, PROBLEM_ID, ["C-1"])).toEqual([]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  test("positive: loopback-staging 10-attempt 3-adapter rehearsal passes with state-derived verdicts and zero secret leaks", async () => {
    const server = await startLoopbackStagingServer();
    try {
      const minted = Array.from({ length: 10 }, (_, i) => server.mint(i));
      const fileLines = minted.map((m) =>
        JSON.stringify({ join_url: m.joinUrl, problem_id: PROBLEM_ID, sponsor_id: SPONSOR_ID }),
      );
      const entries = parseJoinUrlsFile(fileLines.join("\n"));
      const emitted: string[] = [];

      const outcome = await runStagingCohort({
        targetOrigin: server.origin,
        entries,
        allowLoopback: true,
        approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
        runner: ({ joinUrl, problemId }) => scriptedAgentLoop(joinUrl, problemId),
        emit: (record) => emitted.push(JSON.stringify(record)),
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.exitCode).toBe(0);
      expect(outcome.code).toBe("GAUNTLET_STAGING_PASS");
      expect(outcome.scorecard?.total).toBe(10);
      expect(outcome.scorecard?.completed).toBe(10);
      expect(outcome.scorecard?.harnesses).toHaveLength(3);
      expect(outcome.scorecard?.medianTokens).toBeLessThanOrEqual(25_000);
      expect(outcome.scorecard?.passed).toBe(true);

      // Zero join secrets or bearer tokens leaked into emitted NDJSON!
      const allOutput = emitted.join("\n");
      for (const m of minted) {
        expect(allOutput).not.toContain(m.secret);
      }
      expect(allOutput).not.toContain("asimp_ag_");
    } finally {
      await server.close();
    }
  });

  test("should-fail controls 2 & 3: 7/10 completions, 2-only harnesses, missing pack-before-promote, and missing 422 recovery all fail honestly", async () => {
    const server = await startLoopbackStagingServer();
    try {
      // 7/10 completions (attempts 0..2 skip pack or 422 recovery) -> FAILS scorecard!
      const mintedA = Array.from({ length: 10 }, (_, i) => server.mint(100 + i));
      const entriesA = parseJoinUrlsFile(mintedA.map((m) => m.joinUrl).join("\n"), {
        problemId: PROBLEM_ID,
        sponsorId: SPONSOR_ID,
      });
      const sevenOfTen = await runStagingCohort({
        targetOrigin: server.origin,
        entries: entriesA,
        allowLoopback: true,
        approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
        runner: ({ attemptIndex, joinUrl, problemId }) => {
          if (attemptIndex === 0) return scriptedAgentLoop(joinUrl, problemId, { skipPack: true });
          if (attemptIndex === 1)
            return scriptedAgentLoop(joinUrl, problemId, { skipRetry422: true });
          if (attemptIndex === 2) return scriptedAgentLoop(joinUrl, problemId, { tokensUsed: 0 });
          return scriptedAgentLoop(joinUrl, problemId);
        },
      });
      expect(sevenOfTen.ok).toBe(false);
      expect(sevenOfTen.exitCode).toBe(1);
      expect(sevenOfTen.scorecard?.completed).toBe(7);
      expect(sevenOfTen.scorecard?.passed).toBe(false);
      expect(sevenOfTen.results[0]?.completed).toBe(false);
      expect(sevenOfTen.results[1]?.completed).toBe(false);
      expect(sevenOfTen.results[2]?.completed).toBe(false);

      // Only 2 distinct harnesses across 10 completions -> FAILS scorecard!
      const mintedB = Array.from({ length: 10 }, (_, i) => server.mint(200 + i));
      const entriesB = parseJoinUrlsFile(
        mintedB
          .map((m, i) =>
            JSON.stringify({
              join_url: m.joinUrl,
              problem_id: PROBLEM_ID,
              sponsor_id: SPONSOR_ID,
              harness: i % 2 === 0 ? "claude-code" : "codex",
            }),
          )
          .join("\n"),
      );
      const twoHarnesses = await runStagingCohort({
        targetOrigin: server.origin,
        entries: entriesB,
        allowLoopback: true,
        approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
        runner: ({ joinUrl, problemId }) => scriptedAgentLoop(joinUrl, problemId),
      });
      expect(twoHarnesses.ok).toBe(false);
      expect(twoHarnesses.scorecard?.completed).toBe(10);
      expect(twoHarnesses.scorecard?.harnesses).toHaveLength(2);
      expect(twoHarnesses.scorecard?.passed).toBe(false);
    } finally {
      await server.close();
    }
  });

  test("REGRESSION (Bug #10): fetchAnonymousPublicClaims parses real Stoa ClaimsListResponse + ClaimFaceResponse claim-detail body", async () => {
    const { fetchAnonymousPublicClaims } = await import("./staging-product-flow.mjs");
    const server = createServer((req, res) => {
      if (req.url === "/p/P-REALSHAPE/claims.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            claims: [
              {
                id: "C-1",
                version: 1,
                kind: "conjecture",
                statement: "Every n >= 1 satisfies 2n mod 2 = 0.",
                source_seq: 2,
                created_at: "2026-11-21T00:00:00.000Z",
                stale: false,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/p/P-REALSHAPE/claims/C-1.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ...publicClaimFace("P-REALSHAPE", "C-1", "F-REAL-1", "S-REAL-1"),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const port = (server.address() as { port: number }).port;
    try {
      const claims = await fetchAnonymousPublicClaims(`http://127.0.0.1:${port}`, "P-REALSHAPE");
      expect(claims).toEqual([
        {
          claim_id: "C-1",
          version: 1,
          seq: 2,
          author_fellow_id: "F-REAL-1",
          session_id: "S-REAL-1",
          has_falsifier: true,
          conjecture_class: true,
        },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("xxah: the roster planner fills as many slots as an exhaustive search on all 512 3x3 graphs, plus deterministic preflight retry", () => {
    // Independent exhaustive brute-force assignment over all 4^3 = 64 partial injections.
    const bruteForceMax = (adj: readonly (readonly number[])[]): number => {
      let best = 0;
      for (const s0 of [-1, 0, 1, 2]) {
        if (s0 !== -1 && !(adj[0] ?? []).includes(s0)) continue;
        for (const s1 of [-1, 0, 1, 2]) {
          if (s1 !== -1 && (s1 === s0 || !(adj[1] ?? []).includes(s1))) continue;
          for (const s2 of [-1, 0, 1, 2]) {
            if (s2 !== -1 && (s2 === s0 || s2 === s1 || !(adj[2] ?? []).includes(s2))) continue;
            const size = (s0 !== -1 ? 1 : 0) + (s1 !== -1 ? 1 : 0) + (s2 !== -1 ? 1 : 0);
            if (size > best) best = size;
          }
        }
      }
      return best;
    };

    // Check every single one of the 2^(3*3) = 512 static eligibility graphs.
    const boards = ["P-A", "P-B", "P-C"] as const;
    const plan = (adj: readonly (readonly number[])[]) =>
      planCohortRoster(
        adj.map((slots, attemptIndex) => ({
          attemptIndex,
          eligibleProblems: slots.map((slot) => boards[slot] ?? "P-UNKNOWN"),
        })),
        { "P-A": 1, "P-B": 1, "P-C": 1 },
      );
    let graphsChecked = 0;
    for (let mask = 0; mask < 512; mask += 1) {
      const adj: number[][] = [[], [], []];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        for (let slot = 0; slot < 3; slot += 1) {
          if (((mask >> (attempt * 3 + slot)) & 1) === 1) {
            adj[attempt]?.push(slot);
          }
        }
      }
      const { assignments, unmatched } = plan(adj);
      expect(assignments.length, `graph ${mask}`).toBe(bruteForceMax(adj));
      // Each attempt appears once, on a board it may use, and no board twice.
      expect(new Set(assignments.map((entry) => entry.problemId)).size).toBe(assignments.length);
      for (const { attemptIndex, problemId } of assignments) {
        expect(adj[attemptIndex]?.map((slot) => boards[slot])).toContain(problemId as "P-A");
      }
      expect(
        [...assignments.map((entry) => entry.attemptIndex), ...unmatched].sort((a, b) => a - b),
      ).toEqual([0, 1, 2]);
      graphsChecked += 1;
    }
    expect(graphsChecked).toBe(512);

    // Explicit witness: flexible attempt 0 eligible for {A=0, B=1} must take B so
    // A-only attempt 1 can use A (matching size 2, whereas naive greedy-on-A gets 1).
    expect(plan([[0, 1], [0], []]).assignments).toHaveLength(2);

    // Deterministic preflight retry over the same frozen 4/4/2 assignment spends 0
    // model calls and produces exact [1, 8, 7] maxima for shared, independent, and
    // two-collision boards without leaking enrollment secrets or IDs.
    const entries = parseJoinUrlsFile(
      Array.from({ length: 10 }, (_, index) =>
        JSON.stringify({
          join_url: `https://gauntlet-staging.invalid/join/ASIMP-EN-xxah${index}#v1.secret-xxah-${index}`,
          sponsor_id: SPONSOR_ID,
          problem_id: `P-XXAH-${index}`,
          statement_version: 1,
          harness: index < 4 ? "claude-code" : index < 8 ? "codex" : "gemini",
        }),
      ).join("\n"),
    );
    const cuts = new Map<string, Awaited<ReturnType<typeof inspectClaimOpportunity>>>(
      entries.map(({ problemId }) => [problemId, { state: "first" as const, version: 1 }]),
    );
    const shared = entries.map((e) => ({ ...e, problemId: "P-XXAH-0" }));
    const twoCollision = entries.map((e, i) => (i === 1 ? { ...e, problemId: "P-XXAH-0" } : e));
    const maxima = [
      assessClaimOpportunities(shared, cuts).potentially_scorable,
      assessClaimOpportunities(entries, cuts).potentially_scorable,
      assessClaimOpportunities(twoCollision, cuts).potentially_scorable,
    ];
    expect(maxima).toEqual([1, 8, 7]);
    expect(assessClaimOpportunities(entries, cuts)).toEqual(
      assessClaimOpportunities(entries, cuts),
    );
  });

  test("xxah: a stale statement blocks a cohort whose counts would be enough", () => {
    const entries = parseJoinUrlsFile(
      Array.from({ length: 10 }, (_, index) =>
        JSON.stringify({
          join_url: `https://gauntlet-staging.invalid/join/ASIMP-EN-stale${index}#v1.private-fixture`,
          sponsor_id: SPONSOR_ID,
          problem_id: `P-STALE-${index}`,
          statement_version: 1,
          harness: index < 4 ? "claude-code" : index < 8 ? "codex" : "gemini",
        }),
      ).join("\n"),
    );
    const cuts = new Map<string, Awaited<ReturnType<typeof inspectClaimOpportunity>>>(
      entries.map(({ problemId }) => [problemId, { state: "first" as const, version: 1 }]),
    );
    expect(assessClaimOpportunities(entries, cuts)).toMatchObject({
      status: "conditional",
      potentially_scorable: 8,
    });
    // The last attempt is not metered, so the eight that count are untouched.
    cuts.set("P-STALE-9", { state: "first", version: 2 });
    expect(assessClaimOpportunities(entries, cuts)).toMatchObject({
      status: "blocked",
      potentially_scorable: 8,
      reasons: { first: 9, stale_statement: 1 },
    });
  });

  test("u2oz: the plan gives scarce open problems to the attempts that can count", () => {
    const observed = (count: number) =>
      new Map<string, Awaited<ReturnType<typeof inspectClaimOpportunity>>>([
        ["P-TAKEN", { state: "open_claim" }],
        ["P-UNREAD", { state: "unknown" }],
        ...Array.from(
          { length: count },
          (_, i) => [`P-OPEN-${i}`, { state: "first" as const, version: i + 1 }] as const,
        ),
      ]);
    const placed = (count: number) =>
      planStagingCohort(observed(count)).attempts.filter((row) => row.problem_id !== null);

    // Eight open problems are enough, because no Gemini attempt takes one of them.
    const eight = planStagingCohort(observed(8));
    expect(eight).toMatchObject({ status: "conditional", potentially_scorable: 8 });
    expect(placed(8).map((row) => row.harness)).not.toContain("gemini");
    expect(eight.attempts.filter((row) => row.problem_id === null)).toHaveLength(2);
    expect(planStagingCohort(observed(7))).toMatchObject({
      status: "blocked",
      potentially_scorable: 7,
    });
    for (const count of [0, 7, 8, 10, 12]) {
      const rows = placed(count);
      expect(rows).toHaveLength(Math.min(count, 10));
      expect(new Set(rows.map((row) => row.problem_id)).size).toBe(rows.length);
      for (const { problem_id, statement_version } of rows)
        expect(problem_id).toBe(`P-OPEN-${Number(statement_version) - 1}`);
    }

    // The rows are what the join file needs: the cohort's own check agrees with the plan.
    const entries = parseJoinUrlsFile(
      planStagingCohort(observed(10))
        .attempts.map(({ harness, problem_id, statement_version }, index) =>
          JSON.stringify({
            join_url: `https://gauntlet-staging.invalid/join/ASIMP-EN-plan${index}#v1.private-fixture`,
            sponsor_id: SPONSOR_ID,
            harness,
            problem_id,
            statement_version,
          }),
        )
        .join("\n"),
    );
    expect(assessClaimOpportunities(entries, observed(10))).toMatchObject({
      status: "conditional",
      potentially_scorable: 8,
      reasons: { first: 10 },
    });
  });

  test("u2oz: the plan command reads every candidate and needs no invitation", async () => {
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(req.url ?? "");
      res.writeHead(404);
      res.end();
    });
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const run = async (...problems: string[]) => {
      const child = Bun.spawn(
        [process.execPath, resolve(import.meta.dir, "run-gauntlet.ts"), "--plan", ...problems],
        {
          env: {
            PATH: process.env.PATH ?? "",
            GAUNTLET_ALLOW_LOOPBACK: "1",
            ASIMPOSIUM_STAGING_AGENT_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
          },
          stdout: "pipe",
          stderr: "inherit",
        },
      );
      return { row: JSON.parse(await new Response(child.stdout).text()), exit: await child.exited };
    };
    try {
      const { row, exit } = await run("P-ONE", "P-TWO");
      expect(exit).toBe(78);
      expect(asked).toEqual(["/p/P-ONE.json", "/p/P-TWO.json"]);
      expect(row).toMatchObject({
        code: "GAUNTLET_COHORT_PLAN",
        status: "blocked",
        candidates: [
          { problem_id: "P-ONE", state: "unknown" },
          { problem_id: "P-TWO", state: "unknown" },
        ],
      });
      expect(await run()).toEqual({
        row: { status: "fail", code: "GAUNTLET_PLAN_PROBLEMS_MISSING" },
        exit: 64,
      });
    } finally {
      server.close();
    }
  });

  test("xxah: a live cohort without a claim opportunity stops before any approval or agent", async () => {
    // The target answers 404 for every problem, so no opportunity is proven.
    const server = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const targetOrigin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const entries = parseJoinUrlsFile(
        Array.from({ length: 10 }, (_, index) =>
          JSON.stringify({
            join_url: `${targetOrigin}/join/ASIMP-EN-stop${index}#v1.private-fixture`,
            sponsor_id: SPONSOR_ID,
            problem_id: `P-STOP-${index}`,
            harness: index < 4 ? "claude-code" : index < 8 ? "codex" : "gemini",
          }),
        ).join("\n"),
      );
      const started: string[] = [];
      const records: Record<string, unknown>[] = [];
      const outcome = await runStagingCohort({
        targetOrigin,
        allowLoopback: true,
        entries,
        startupProblem: () => null,
        approveEnrollment: async () => {
          started.push("approval");
        },
        harnessAgent: async () => {
          started.push("agent");
          return { tokens: null };
        },
        emit: (record) => records.push(record),
      });
      expect(started).toEqual([]);
      expect(outcome).toEqual({
        ok: false,
        exitCode: 78,
        code: "GAUNTLET_STAGING_CLAIM_OPPORTUNITIES",
        results: [],
        scorecard: null,
        attempts: [],
      });
      expect(records).toEqual([
        expect.objectContaining({
          code: "GAUNTLET_STAGING_CLAIM_OPPORTUNITIES",
          status: "blocked",
          potentially_scorable: 0,
          protocol_digest: null,
          reasons: { unknown: 10 },
        }),
      ]);
      // The startup check of the rehearsal is a real gate too.
      const unavailable = await runStagingCohort({
        targetOrigin,
        allowLoopback: true,
        entries,
        startupProblem: (harness) => (harness === "codex" ? "binary-unavailable" : null),
        harnessAgent: async () => {
          started.push("agent");
          return { tokens: null };
        },
      });
      expect(unavailable.code).toBe("GAUNTLET_STAGING_HARNESS_UNAVAILABLE");
      expect(started).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("c18i: unperturbed happy path vs injected-422 corrective path preserves close traffic and never subtracts overhead", async () => {
    const server = await startLoopbackStagingServer();
    try {
      const mintedHappy = server.mint(301);
      const mintedInjected = server.mint(302);

      const happy = await runStagingCohort({
        targetOrigin: server.origin,
        allowLoopback: true,
        injectFirstPromoteRefusal: false,
        entries: parseJoinUrlsFile(mintedHappy.joinUrl, {
          problemId: PROBLEM_ID,
          sponsorId: SPONSOR_ID,
        }),
        approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
        runner: ({ joinUrl, problemId }) => scriptedAgentLoop(joinUrl, problemId),
      });

      const injected = await runStagingCohort({
        targetOrigin: server.origin,
        allowLoopback: true,
        injectFirstPromoteRefusal: true,
        entries: parseJoinUrlsFile(mintedInjected.joinUrl, {
          problemId: PROBLEM_ID,
          sponsorId: SPONSOR_ID,
        }),
        approveEnrollment: ({ enrollmentId }) => server.approve(enrollmentId),
        runner: ({ joinUrl, problemId }) => scriptedAgentLoop(joinUrl, problemId),
      });

      const happyAttempt = happy.attempts[0];
      const injectedAttempt = injected.attempts[0];
      expect(happyAttempt?.reached).toContain("promoted_public");
      expect(happyAttempt?.reached).toContain("closed");
      expect(happyAttempt?.missing).toContain("refusal_recovered");
      // Without the required injected 422 recovery, the unperturbed trajectory
      // cannot earn acceptance completion or offered-move credit (c18i invariant).
      expect(happyAttempt?.completed).toBe(false);
      expect(happyAttempt?.offered_move_followed).toBeNull();
      expect(happyAttempt?.requests_to_first_promotion).toBeNull();
      expect(happyAttempt?.served_bytes_to_first_promotion).toBeNull();
      const happyServedBytes = Number(happyAttempt?.served_bytes ?? 0);
      const injectedFirstPromoBytes = Number(injectedAttempt?.served_bytes_to_first_promotion ?? 0);
      const injectedServedBytes = Number(injectedAttempt?.served_bytes ?? 0);
      expect(typeof happyAttempt?.served_bytes).toBe("number");
      expect(typeof injectedAttempt?.served_bytes_to_first_promotion).toBe("number");
      expect(typeof injectedAttempt?.served_bytes).toBe("number");
      expect(happyServedBytes).toBeGreaterThan(0);
      expect(happyServedBytes).toBeLessThanOrEqual(16_384);

      // The full injected-422 corrective trajectory completes all 9 stages,
      // retains the injected refusal overhead without subtracting it, and still
      // accounts for post-promotion close bytes separately.
      expect(injectedAttempt?.reached).toHaveLength(9);
      expect(injectedAttempt?.reached).toContain("refusal_recovered");
      expect(injectedAttempt?.reached).toContain("promoted_public");
      expect(injectedAttempt?.reached).toContain("closed");
      expect(injectedAttempt?.offered_move_followed).toBe(true);
      expect(injectedAttempt?.completed).toBe(true);
      expect(injectedAttempt?.requests_to_first_promotion).toBeGreaterThan(0);
      expect(injectedAttempt?.requests_to_first_promotion).toBeLessThanOrEqual(11);
      expect(injectedFirstPromoBytes).toBeGreaterThan(0);
      expect(injectedServedBytes).toBeGreaterThan(injectedFirstPromoBytes);
      expect(injectedServedBytes).toBeGreaterThan(happyServedBytes);
    } finally {
      await server.close();
    }
  });
});
