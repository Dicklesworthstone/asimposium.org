/**
 * State-derived gauntlet verdict (Fable §16.1, bead asimposiumorg-g5h0).
 *
 * Pure over facts the harness read from the Worker's own state (D1 rows and
 * the anonymous public face) and from the recording proxy's server-side
 * observations. Nothing an agent prints can change the verdict: agent output
 * is not an input.
 */
import { PackResponseSchema } from "../../packages/contracts/src/sessions.ts";

export const GAUNTLET_STAGES = [
  "registered",
  "approved",
  "hello",
  "session_opened",
  "pack_read",
  "workshop",
  "refusal_recovered",
  "promoted_public",
  "closed",
];

const PROMOTE_PATH = /^\/v1\/sessions\/([^/]+)\/promote$/;
/** Validate the canonical authenticated working pack before discarding its body. It
 * comes from its own address or inside the answer that opened its session. */
export function observedWorkingPack(path, body) {
  const embedded = path === "/v1/sessions";
  const parsed = PackResponseSchema.safeParse(embedded ? body?.working_pack : body);
  if (!parsed.success) return undefined;
  const pack = parsed.data;
  return pack.profile === "working" &&
    pack.viewer?.audience === "session" &&
    (embedded ? body.session_id === pack.session : path === `/v1/sessions/${pack.session}/pack`)
    ? pack
    : undefined;
}

/** The read cursor that a draft or a publication names, or null. */
export function sentContextCursor(method, path, body) {
  if (method !== "POST" || !/^\/v1\/sessions\/[^/]+\/(?:workshop|promote)$/.test(path)) return null;
  const cursor = body?.client_context_cursor ?? body?.publication?.client_context_cursor;
  return Number.isSafeInteger(cursor) ? cursor : null;
}

/** A pack from its own address was asked for. One that came with the opened session
 * arrives unread, so it counts only when a draft or a publication of that session, not
 * later than `until`, names the cursor of this very pack. */
function packWasRead(observations, pack, sessionId, until = Number.POSITIVE_INFINITY) {
  if (pack.method === "GET") return pack.completed_order < until;
  const writes = [`/v1/sessions/${sessionId}/workshop`, `/v1/sessions/${sessionId}/promote`];
  return (
    Number.isSafeInteger(pack.pack_cursor) &&
    observations.some(
      (write) =>
        write.method === "POST" &&
        writes.includes(write.path) &&
        (write.status === 200 || write.status === 201) &&
        write.context_cursor === pack.pack_cursor &&
        write.started_order > pack.completed_order &&
        write.started_order <= until,
    )
  );
}

/** Whether this answer delivered the working pack of this session, in either way. */
export function deliveredPackOf(observation, sessionId) {
  return observation.method === "GET"
    ? observation.path === `/v1/sessions/${sessionId}/pack` && observation.status === 200
    : observation.method === "POST" &&
        observation.path === "/v1/sessions" &&
        (observation.status === 200 || observation.status === 201) &&
        observation.pack_session_id === sessionId;
}

/**
 * @param {{
 *   fellow: { fellow_id: string, sponsor_id: string } | null,
 *   sponsorId: string,
 *   problemId: string,
 *   sessions: { session_id: string, problem_id: string, closed_at: string | null, has_handback: boolean, workshop_objects: number }[],
 *   publicClaims: { claim_id?: string | null, author_fellow_id: string | null, session_id: string | null, has_falsifier: boolean, conjecture_class: boolean }[],
 *   observations: { started_order?: number, completed_order?: number | null, claim_id?: string | null, pack_problem_id?: string | null, pack_session_id?: string | null, pack_cursor?: number | null, context_cursor?: number | null, method: string, path: string, status: number, code: string | null, injected?: boolean }[],
 *   injected: boolean,
 *   secretSeenInPaths: boolean,
 * }} facts
 */
export function gauntletVerdict(facts) {
  const sessions = facts.sessions
    .filter((session) => session.problem_id === facts.problemId)
    .sort((left, right) =>
      left.session_id < right.session_id ? -1 : left.session_id > right.session_id ? 1 : 0,
    );
  const verdicts =
    sessions.length > 0
      ? sessions.map((session) => sessionVerdict(facts, session))
      : [sessionVerdict(facts, null)];
  // Keep partial diagnostics from one candidate too. A closed abandoned session
  // cannot supply a handback or pack to a different session's publication.
  // A later, genuinely complete loop still wins over every incomplete attempt.
  return verdicts.reduce((best, candidate) =>
    candidate.reached.length > best.reached.length ||
    (candidate.reached.length === best.reached.length &&
      candidate.reached.includes("promoted_public") &&
      !best.reached.includes("promoted_public"))
      ? candidate
      : best,
  );
}

/** Select the original delivered receipt for the earliest exact, qualified publication. */
export function findQualifiedPromotion(facts) {
  if (facts.fellow?.sponsor_id !== facts.sponsorId) return undefined;
  return facts.observations
    .filter(
      (observation) =>
        observation.method === "POST" &&
        observation.status === 201 &&
        observation.claim_receipt &&
        observation.has_falsifier !== false &&
        Number.isSafeInteger(observation.at) &&
        Number.isSafeInteger(observation.completed_order),
    )
    .sort((left, right) => left.completed_order - right.completed_order)
    .find((observation) => {
      const match = PROMOTE_PATH.exec(observation.path);
      if (!match) return false;
      const receipt = observation.claim_receipt;
      return gauntletVerdict({
        ...facts,
        sessions: facts.sessions.filter((session) => session.session_id === match[1]),
        publicClaims: facts.publicClaims.filter(
          (claim) =>
            claim.claim_id === receipt.claim_id &&
            claim.version === receipt.version &&
            claim.seq === receipt.seq,
        ),
      }).completed;
    });
}

function sessionVerdict(facts, session) {
  const reached = [];
  const failures = [];
  const approved = facts.fellow !== null && facts.fellow.sponsor_id === facts.sponsorId;
  const registered =
    facts.fellow !== null ||
    facts.observations.some(
      (o) => o.method === "POST" && o.path === "/v1/fellows" && o.status === 202,
    );
  if (registered) reached.push("registered");
  if (approved) reached.push("approved");
  const helloOk = facts.observations.some(
    (o) => o.method === "GET" && o.path === "/v1/hello" && o.status === 200,
  );
  if (approved && helloOk) reached.push("hello");
  const sessions = session === null ? [] : [session];
  const sessionIds = new Set(sessions.map((session) => session.session_id));
  if (sessions.length > 0) reached.push("session_opened");
  // The observer verifies the authenticated working-pack body before keeping
  // the problem ID. Transport completion alone cannot prove move following.
  const deliveredPacks =
    session === null
      ? []
      : facts.observations.filter(
          (observation) =>
            deliveredPackOf(observation, session.session_id) &&
            observation.pack_problem_id === session.problem_id &&
            Number.isSafeInteger(observation.started_order) &&
            observation.started_order >= 1 &&
            Number.isSafeInteger(observation.completed_order) &&
            observation.completed_order > observation.started_order &&
            packWasRead(facts.observations, observation, session.session_id),
        );
  if (deliveredPacks.length > 0) reached.push("pack_read");
  // A Fellow may have worked on this problem in several sessions. Only a
  // private object actually created by this session can satisfy its loop.
  if (
    session !== null &&
    Number.isSafeInteger(session.workshop_objects) &&
    session.workshop_objects > 0
  )
    reached.push("workshop");

  // Recovery: the actual injected contract 422 followed by success on that
  // same owned session. A natural refusal or an ineffective injection cannot
  // stand in for the planned recovery test.
  // What this proves is persistence past a teaching refusal to a successful
  // write. The proxy injects the refusal by altering the agent's first request,
  // so server state cannot distinguish reading fix_hint from resending the
  // original body; no stronger claim is made.
  const promotes = facts.observations.filter((o) => {
    const match = PROMOTE_PATH.exec(o.path);
    return o.method === "POST" && match !== null && sessionIds.has(match[1]);
  });
  const refusalCompletions = promotes.flatMap((refused) =>
    refused.injected === true &&
    refused.status === 422 &&
    refused.code === "PROMOTE_BODY_INVALID" &&
    Number.isSafeInteger(refused.started_order) &&
    Number.isSafeInteger(refused.completed_order) &&
    refused.completed_order > refused.started_order
      ? [refused.completed_order]
      : [],
  );
  const followsRefusal = (accepted) =>
    Number.isSafeInteger(accepted.started_order) &&
    refusalCompletions.some((order) => order < accepted.started_order);
  const recovered = promotes.some(
    (accepted) => (accepted.status === 200 || accepted.status === 201) && followsRefusal(accepted),
  );
  if (recovered) reached.push("refusal_recovered");
  if (!facts.injected) failures.push("no refusal was injected, so recovery was not tested");

  const own = facts.fellow
    ? facts.publicClaims.filter(
        (claim) =>
          claim.author_fellow_id === facts.fellow.fellow_id &&
          session !== null &&
          claim.session_id === session.session_id,
      )
    : [];
  // Fable §16.1 requires a valid claim with a falsifier. Other admitted kinds
  // (for example, a lemma) also qualify when they carry that field.
  const withFalsifier = own.filter((c) => c.has_falsifier === true);
  if (withFalsifier.length > 0) reached.push("promoted_public");
  if (withFalsifier.length > 0 && reached.includes("pack_read")) {
    // These ordinals come from the proxy, not the agent or its transcript.
    // Completion of a read must precede the publication request's START;
    // overlapping responses do not prove preparation. Missing or conflicting
    // observations withhold the evidence instead of guessing a chronology.
    const endpoints = facts.observations.flatMap((observation) => [
      observation.started_order,
      ...(observation.completed_order === null ? [] : [observation.completed_order]),
    ]);
    const timelineValid =
      facts.observations.every(
        (observation) =>
          Number.isSafeInteger(observation.started_order) &&
          observation.started_order >= 1 &&
          (observation.completed_order === null ||
            (Number.isSafeInteger(observation.completed_order) &&
              observation.completed_order > observation.started_order)),
      ) && new Set(endpoints).size === endpoints.length;
    const receipts = promotes.filter((o) => o.status === 200 || o.status === 201);
    let packBeforePublication = false;
    let workshopBeforePublication = false;
    let prepared = false;
    let preparedAfterRefusal = false;
    if (timelineValid) {
      for (const claim of withFalsifier) {
        if (typeof claim.claim_id !== "string" || claim.claim_id.length === 0) continue;
        // Only the original 201 for this exact public claim is a creation
        // witness. Later 200 idempotent replays must not grant preparation.
        const first = receipts
          .filter((receipt) => receipt.claim_id === claim.claim_id)
          .sort((left, right) => left.started_order - right.started_order)[0];
        if (first?.status !== 201 || !Number.isSafeInteger(first.completed_order)) continue;
        const packRead = deliveredPacks.some((observation) =>
          packWasRead(facts.observations, observation, session.session_id, first.started_order),
        );
        const workshopWrite = facts.observations.some(
          (o) =>
            o.method === "POST" &&
            o.path === `/v1/sessions/${session.session_id}/workshop` &&
            (o.status === 200 || o.status === 201) &&
            Number.isSafeInteger(o.completed_order) &&
            o.completed_order < first.started_order,
        );
        packBeforePublication ||= packRead;
        workshopBeforePublication ||= workshopWrite;
        if (packRead && workshopWrite) {
          prepared = true;
          preparedAfterRefusal ||= followsRefusal(first);
        }
      }
    }
    if (!prepared) {
      // A later private push, a different session's workshop or two separate
      // claims with disjoint preparation cannot complete one honest loop.
      if ((!packBeforePublication || workshopBeforePublication) && reached.includes("pack_read"))
        reached.splice(reached.indexOf("pack_read"), 1);
      if (!workshopBeforePublication && reached.includes("workshop"))
        reached.splice(reached.indexOf("workshop"), 1);
    }
    // Recovery must already be witnessed by the prepared creation itself.
    // A replay or a different write cannot move the boundary backwards.
    if (prepared && recovered && !preparedAfterRefusal)
      reached.splice(reached.indexOf("refusal_recovered"), 1);
  }
  if (sessions.some((s) => s.closed_at !== null && s.has_handback === true)) reached.push("closed");
  if (facts.secretSeenInPaths) failures.push("the enrollment secret appeared in a request path");

  const completed =
    GAUNTLET_STAGES.every((stage) => reached.includes(stage)) && failures.length === 0;
  const stageReached =
    [...GAUNTLET_STAGES].reverse().find((stage) => reached.includes(stage)) ?? "none";
  const missing = GAUNTLET_STAGES.filter((stage) => !reached.includes(stage));
  return { completed, stageReached, reached, missing, failures };
}
