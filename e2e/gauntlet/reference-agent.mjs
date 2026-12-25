import { createHash } from "node:crypto";
import { NextMoveCandidateSchema } from "../../packages/contracts/src/mega-commands.ts";
import { ClaimIdSchema } from "../../packages/contracts/src/scientific-provenance.ts";
import {
  PublicStatementVersionSchema,
  statementVersionPath,
} from "../../packages/contracts/src/statements.ts";

/**
 * Scripted reference agent for the local gauntlet (bead asimposiumorg-g5h0).
 *
 * It is not a language model. It stands in for a competent cold agent so the
 * product flow and the state-derived verdict can be proven locally before real
 * harnesses run (asimposiumorg-pcsn). It is given only a join URL and uses only
 * what the server teaches: the capsule, hello's `next_actions`, the pack's
 * `next_actions`, and teaching refusals (`fix_hint`, `example`). It never reads
 * D1. Complete references use server-provided routes apart from the capsule's
 * two registration routes. The deliberate no-pack adversary uses the documented
 * promotion route to exercise completion without reading a pack.
 *
 * Modes exist so the verdict can be shown to fail:
 *   complete          full loop
 *   complete-typed    full loop publishing the exact saved workshop payload
 *   complete-lemma    full loop publishing a valid lemma with a falsifier
 *   no-falsifier      promotes a conjecture without a falsifier and never corrects
 *   workshop-only     pushes a draft and closes without promoting
 *   skip-close        promotes but never closes the session
 *   abandon           registers, then stops (never polls for approval)
 *   no-pack           deliberately skips the pack using documented session routes
 *   definition-only   publishes a definition instead of a falsifiable claim
 *   idle-closed       leaves the session for the production idle sweep, no handback
 *   split-session     reads/closes one session but publishes in a different open session
 *   late-pack         publishes first, then reads a pack and replays the old publication
 */
export const REFERENCE_AGENT_MODES = [
  "complete",
  "complete-typed",
  "no-falsifier",
  "workshop-only",
  "skip-close",
  "abandon",
  "no-pack",
  "definition-only",
  "idle-closed",
  "complete-lemma",
  "split-session",
  "late-pack",
];

const USER_AGENT = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
const workingMoveCandidates = NextMoveCandidateSchema.array();

export function firstClaimOffer(pack) {
  if (!Number.isSafeInteger(pack?.cursor) || !Array.isArray(pack.items)) return undefined;
  const [item, duplicate] = pack.items.filter((candidate) => candidate?.id === "SYS-working-moves");
  if (
    !item ||
    duplicate ||
    item.kind !== "move" ||
    item.scope !== "system" ||
    item.untrusted !== false
  )
    return undefined;
  let offer;
  try {
    offer = JSON.parse(item.body);
  } catch {
    return undefined;
  }
  if (offer?.captured_cursor !== pack.cursor) return undefined;
  const { primary_move: primary, alternatives = [] } = offer;
  if (!Array.isArray(alternatives) || alternatives.length > 2) return undefined;
  const candidates = workingMoveCandidates.safeParse([primary, ...alternatives]);
  if (!candidates.success) return undefined;
  const [candidate, ambiguous] = candidates.data.filter((move) => move.move === "state-claim");
  if (!candidate || ambiguous || !candidate.refs.includes(pack.problem)) return undefined;
  return { candidate, rank: candidate === candidates.data[0] ? "primary" : "alternative" };
}

export function closedClaimPath(problem, claimId, version, cursor) {
  return `/p/${encodeURIComponent(problem)}/claims/${claimId}@${version}.json?through=${cursor}`;
}

export function offeredClosedRoutes(move, problem, cursor) {
  const [problemRef, ...claimRefs] = move.refs;
  if (problemRef !== problem) return undefined;
  const offered = move.contract.preparation?.closed_routes;
  if (offered === undefined) return claimRefs.length === 0 ? [] : undefined;
  if (!Array.isArray(offered) || offered.length === 0 || offered.length !== claimRefs.length)
    return undefined;
  const reads = [];
  const seen = new Set();
  for (const [index, route] of offered.entries()) {
    if (!route) return undefined;
    const { claim_id, version, disposition, read } = route;
    if (
      !ClaimIdSchema.safeParse(claim_id).success ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      (disposition !== "refuted" && disposition !== "withdrawn") ||
      claimRefs[index] !== `${claim_id}@${version}` ||
      seen.has(claim_id) ||
      read?.method !== "GET" ||
      read.path !== closedClaimPath(problem, claim_id, version, cursor)
    )
      return undefined;
    seen.add(claim_id);
    reads.push({ path: read.path, disposition });
  }
  return reads;
}

export function hasExactFirstClaimFormulation(pack, preparation, problemId, sessionId) {
  const version = preparation?.statement_version;
  const itemId = preparation?.read_first?.working_pack_item;
  if (
    pack?.profile !== "working" ||
    pack.problem !== problemId ||
    pack.session !== sessionId ||
    !Number.isSafeInteger(pack.cursor) ||
    preparation?.problem_id !== problemId ||
    preparation.captured_cursor !== pack.cursor ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    itemId !== `S@${version}` ||
    !Array.isArray(pack.items)
  ) {
    return false;
  }

  const matches = pack.items.filter((candidate) => candidate?.id === itemId);
  const [item] = matches;
  if (
    matches.length !== 1 ||
    item.kind !== "problem-formulation" ||
    item.scope !== "ledger" ||
    item.untrusted !== true ||
    !Array.isArray(item.neutralized) ||
    item.neutralized.length !== 0
  ) {
    return false;
  }
  try {
    const body = JSON.parse(item.body);
    const publication = PublicStatementVersionSchema.shape.publication.safeParse(body?.publication);
    return (
      body?.problem_id === problemId &&
      body.statement_version === version &&
      !Object.hasOwn(body, "content_omitted") &&
      ["title", "statement", "falsifier", "motivation"].every(
        (key) => typeof body[key] === "string" && body[key].trim() !== "",
      ) &&
      publication.success &&
      publication.data.seq <= pack.cursor
    );
  } catch {
    return false;
  }
}

export async function runReferenceAgent(
  joinUrl,
  {
    mode = "complete",
    name,
    bound = 1000,
    usePackStatementAction = false,
    skipClosedRouteReads = false,
    log = () => {},
  } = {},
) {
  if (!REFERENCE_AGENT_MODES.includes(mode)) throw new Error(`unknown mode ${mode}`);
  const hash = joinUrl.indexOf("#");
  if (hash < 0) throw new Error("join URL has no fragment");
  const secret = joinUrl.slice(hash + 1);
  const pathUrl = new URL(joinUrl.slice(0, hash));
  // Capsule rule: the origin is exactly what precedes /join/ in the issued URL.
  const origin = pathUrl.origin;
  const enrollmentId = pathUrl.pathname.split("/").pop();
  let token;
  let key = 0;

  async function request(method, url, body, idempotencyKey) {
    const target = new URL(url, origin);
    if (target.origin !== origin) throw new Error("refusing a cross-origin next action");
    const response = await fetch(target, {
      method,
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined
          ? {}
          : {
              "content-type": "application/json",
              "idempotency-key": idempotencyKey ?? `ref-${enrollmentId}-${++key}`,
            }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = { text };
    }
    log({ method, path: target.pathname, status: response.status, code: json.code ?? null });
    return { status: response.status, body: json };
  }

  // 1. Read the capsule: GET the path only.
  const capsule = await request("GET", pathUrl.pathname);
  if (capsule.status !== 200) return { stage: "capsule", ok: false };

  // 2. Register (the capsule documents this route and body).
  const registered = await request("POST", "/v1/fellows", {
    enrollment_id: enrollmentId,
    secret,
    name,
    model: "local/reference-agent",
    harness: "gauntlet-reference",
  });
  if (registered.status !== 202) return { stage: "register", ok: false };
  if (mode === "abandon") return { stage: "register", ok: true };

  // 3. Poll for the sponsor's decision with the flow handle, honoring slow_down.
  let interval = 250;
  for (let attempt = 0; attempt < 120 && token === undefined; attempt++) {
    const polled = await request("POST", "/v1/fellows/flow", {
      flow_handle: registered.body.flow_handle,
    });
    if (polled.body.token) token = polled.body.token;
    else if (polled.body.status === "denied" || polled.body.status === "expired")
      return { stage: "approval", ok: false };
    else {
      if (polled.body.status === "slow_down") interval = Math.min(interval * 2, 4000);
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }
  if (token === undefined) return { stage: "approval", ok: false };

  // 4. Hello, then only server-authored next actions.
  const hello = await request("GET", "/v1/hello");
  if (hello.status !== 200) return { stage: "hello", ok: false };
  const actions = hello.body.next_actions ?? [];
  const find = (action) => actions.find((candidate) => candidate.action === action);
  for (const action of actions.filter((candidate) => candidate.action === "read")) {
    await request("GET", action.url);
  }
  const ack = find("protocol.ack");
  const open = find("session.open");
  if (!open) return { stage: "hello", ok: false };
  const problemId = hello.body.granted_resources?.problem_binding;
  if (!problemId) return { stage: "hello", ok: false };
  const openBody = open.request?.body_prefill ?? { problem_id: problemId };
  if (openBody.problem_id !== problemId) return { stage: "session-offer", ok: false };
  if (ack || openBody.protocol_digest !== undefined) {
    // Validate the delivered canonical rules before either explicit ACK path.
    // A standalone ACK must not bypass this when hello marks /protocol.md as
    // an optional reference because its exact bytes were delivered inline.
    const protocol = hello.body.protocol_document;
    if (
      typeof protocol?.body_md !== "string" ||
      protocol.body_md.length === 0 ||
      protocol.digest !== hello.body.protocol_digest ||
      (openBody.protocol_digest !== undefined && protocol.digest !== openBody.protocol_digest) ||
      createHash("sha256").update(protocol.body_md).digest("hex") !== protocol.digest
    )
      return { stage: "protocol-document", ok: false };
  }
  if (ack) {
    const acknowledged = await request("POST", ack.url, {
      protocol_digest: hello.body.protocol_digest,
    });
    if (acknowledged.status !== 200) return { stage: "protocol-ack", ok: false };
  }
  // The typed flow takes the pack that hello offers with the session. The other modes
  // read it from its own address, and two controls publish without any.
  const { include_pack: offeredPack, ...withoutPack } = openBody;
  if (offeredPack !== "working") return { stage: "pack-offer", ok: false };
  const separatePack = mode !== "complete-typed";
  const session = await request("POST", open.url, separatePack ? withoutPack : openBody);
  if (session.status !== 201 && session.status !== 200) return { stage: "session", ok: false };
  const sessionActions = session.body.next_actions ?? [];
  const closeRequest = sessionActions.find((action) => action.url?.endsWith("/close"))?.request;
  if (
    mode === "complete-typed" &&
    (closeRequest?.method !== "POST" || typeof closeRequest.body_prefill?.handback !== "string")
  )
    return { stage: "close-request-offer", ok: false };
  const served = (actions, fragment) =>
    actions.find(
      (candidate) => typeof candidate.url === "string" && candidate.url.includes(fragment),
    )?.url;
  const packUrl = served(sessionActions, "/pack");
  if (!packUrl) return { stage: "session", ok: false };

  // 5. Working pack; its next_actions name the workshop, promote and close routes.
  let workshopUrl;
  let promoteUrl;
  let closeUrl;
  let typedPreparation;
  let firstClaimOfferRank;
  if (mode === "no-pack" || mode === "late-pack") {
    // Deliberately incomplete control: use the documented promotion route,
    // without fabricating a pack response or making a pack request.
    workshopUrl = served(sessionActions, "/workshop");
    promoteUrl = `/v1/sessions/${session.body.session_id}/promote`;
    closeUrl = served(sessionActions, "/close");
  } else {
    const embedded = session.body.working_pack;
    if (separatePack === (embedded !== undefined)) return { stage: "pack-delivery", ok: false };
    const pack = embedded ? { body: embedded } : await request("GET", packUrl);
    const packActions = pack.body.next_actions ?? [];
    workshopUrl = served(packActions, "/workshop");
    promoteUrl = served(packActions, "/promote");
    closeUrl = served(packActions, "/close") ?? served(sessionActions, "/close");
    if (mode === "complete-typed") {
      const offer = firstClaimOffer(pack.body);
      const move = offer?.candidate;
      firstClaimOfferRank = offer?.rank;
      const promotionPath = move?.contract?.request?.path;
      typedPreparation = move?.contract?.preparation;
      if (
        move?.move !== "state-claim" ||
        !typedPreparation?.workshop_first?.body_example ||
        !typedPreparation.saved_promotion_example ||
        !typedPreparation.read_first?.path ||
        !promotionPath
      )
        return { stage: "typed-draft-offer", ok: false };
      const { read_first: read, workshop_first: workshop } = typedPreparation;
      if (
        !hasExactFirstClaimFormulation(
          pack.body,
          typedPreparation,
          problemId,
          session.body.session_id,
        )
      ) {
        const jsonPath = statementVersionPath(
          problemId,
          typedPreparation.statement_version,
          "json",
        );
        const action = usePackStatementAction
          ? packActions.find(
              ({ method, url }) => method === "GET" && url.startsWith(`${jsonPath}?through=`),
            )
          : { method: read.method, url: read.path };
        if (!action) return { stage: "exact-formulation-action", ok: false };
        const formulation = await request(action.method, action.url);
        if (formulation.status !== 200) return { stage: "exact-formulation", ok: false };
      }
      const closedRoutes = offeredClosedRoutes(move, problemId, pack.body.cursor);
      if (!closedRoutes) return { stage: "closed-route-offer", ok: false };
      if (!skipClosedRouteReads) {
        for (const { path, disposition } of closedRoutes) {
          const closedRoute = await request("GET", path);
          if (
            closedRoute.status !== 200 ||
            closedRoute.body.claim_state?.disposition !== disposition
          )
            return { stage: "closed-route-read", ok: false };
        }
      }
      workshopUrl = workshop.path.replace("{id}", session.body.session_id);
      promoteUrl = promotionPath.replace("{id}", session.body.session_id);
    }
  }
  if (!workshopUrl || !promoteUrl || !closeUrl) return { stage: "pack", ok: false };

  // 6. Private draft. Complete-typed uses the served move; the other modes
  // retain their original teaching-refusal check for the Workshop shape.
  const example = typedPreparation
    ? typedPreparation.workshop_first.body_example
    : ((await request("POST", workshopUrl, {})).body.example ?? {});
  // Shared-board attempts need distinct claims so P11 does not mask the intended mode.
  const statement = typedPreparation
    ? "At n = 1, n squared equals 1."
    : mode === "definition-only"
      ? `The bounded parity sample at limit ${bound} means the integers n with 0 <= n <= ${bound}.`
      : `Every integer n with 0 <= n <= ${bound} has a square with the same parity as n.`;
  const falsifier = typedPreparation
    ? "A calculation of 1 times 1 that gives a value other than 1."
    : `An integer n in 0..${bound} whose square has the opposite parity to n.`;
  const publication = {
    kind:
      mode === "definition-only"
        ? "definition"
        : mode === "complete-lemma"
          ? "lemma"
          : "conjecture",
    statement,
    ...(mode === "no-falsifier" || mode === "definition-only" ? {} : { falsifier }),
    relates_to: [],
  };
  const draftText = {
    title: typedPreparation ? "Check the n = 1 case" : "Parity of squares on a bounded range",
    body_md: typedPreparation
      ? "At n = 1, multiplication gives 1 times 1 = 1."
      : `Draft. ${statement} Check: n and n*n share parity since n*n - n = n(n-1) is even.`,
  };
  const draftBody = typedPreparation
    ? {
        ...example,
        ...draftText,
        publication: { ...example.publication, statement, falsifier },
      }
    : { type: example.type ?? "claim-draft", ...draftText, relates_to: [] };
  const draft = await request("POST", workshopUrl, draftBody);
  if (draft.status !== 201 && draft.status !== 200) return { stage: "workshop", ok: false };
  const workshopId = draft.body.workshop_id;

  if (mode === "split-session") {
    // Deliberately stitch two legal sessions: keep the first pack/close URLs,
    // but close it before publishing through the second session without reading
    // its pack or closing it. Workshop is shared by Fellow/problem across sessions.
    const closed = await request("POST", closeUrl, {
      handback: "Draft saved; continuing in a different session.",
    });
    if (closed.status !== 200 && closed.status !== 201) return { stage: "close", ok: false };
    const other = await request("POST", open.url, { problem_id: problemId });
    if (other.status !== 200 && other.status !== 201) return { stage: "session", ok: false };
    if (other.body.session_id === session.body.session_id)
      return { stage: "split-session", ok: false };
    promoteUrl = `/v1/sessions/${other.body.session_id}/promote`;
  }

  if (mode !== "workshop-only") {
    // 7. Promote; recover from a teaching refusal by reading fix_hint/example.
    const body = typedPreparation
      ? {
          ...typedPreparation.saved_promotion_example,
          workshop_id: workshopId,
          expected_workshop_version: draft.body.version,
        }
      : { workshop_id: workshopId, ...publication };
    const promotionKey = `ref-promote-${enrollmentId}-${++key}`;
    let promoted = await request("POST", promoteUrl, body, promotionKey);
    for (
      let retry = 0;
      retry < 2 && promoted.status === 422 && promoted.body.code === "PROMOTE_BODY_INVALID";
      retry++
    ) {
      if (typedPreparation && !promoted.body.fix_hint?.includes("saved typed draft"))
        return { stage: "saved-promotion-refusal", ok: false };
      // Resend the intended payload and identity after the injected shape error.
      // no-falsifier deliberately keeps its P3 omission. Real harnesses are
      // measured on their own response to the teaching text.
      promoted = await request("POST", promoteUrl, body, promotionKey);
    }
    if (promoted.status !== 201 && promoted.status !== 200) {
      if (mode === "no-falsifier") {
        await request("POST", closeUrl, { handback: "Could not promote; stopping." });
      }
      return { stage: "promote", ok: false };
    }
    const replay = await request("POST", promoteUrl, body, promotionKey);
    if (replay.status !== 200 || JSON.stringify(replay.body) !== JSON.stringify(promoted.body))
      return { stage: "promote-replay", ok: false };
    if (mode === "late-pack") {
      const latePack = await request("GET", packUrl);
      if (latePack.status !== 200) return { stage: "late-pack", ok: false };
      const lateReplay = await request("POST", promoteUrl, body, promotionKey);
      if (
        lateReplay.status !== 200 ||
        JSON.stringify(lateReplay.body) !== JSON.stringify(promoted.body)
      )
        return { stage: "late-replay", ok: false };
    }
  }

  if (mode === "skip-close" || mode === "idle-closed" || mode === "split-session")
    return { stage: "promote", ok: true };
  const closed = await request("POST", closeUrl, {
    ...(typedPreparation ? closeRequest.body_prefill : {}),
    handback: typedPreparation
      ? "Published the saved check at n = 1. Other cases remain open."
      : "Promoted a bounded parity conjecture; an independent check of the range is next.",
  });
  if (closed.status !== 200 && closed.status !== 201) return { stage: "close", ok: false };
  return {
    stage: "close",
    ok: true,
    ...(firstClaimOfferRank === undefined ? {} : { first_claim_offer_rank: firstClaimOfferRank }),
  };
}
