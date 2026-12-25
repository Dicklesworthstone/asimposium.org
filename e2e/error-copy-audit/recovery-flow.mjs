/** Scripted W10.9 HTTP client. A stop, a replay and a repaired write have
 * different postconditions. None is a measurement of a model's reasoning. */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { containsCredentialShape } from "../../packages/contracts/src/diagnostic-safety.ts";
import {
  EnrollmentHelloResponseSchema,
  FellowTokenSchema,
  STAGING_STOA_ORIGIN,
} from "../../packages/contracts/src/enrollment.ts";
import {
  EventTailNdjsonPageEndSchema,
  EventTailResponseSchema,
  PublicEventEnvelopeSchema,
} from "../../packages/contracts/src/event-tail.ts";
import {
  ClaimFaceResponseSchema,
  ProblemFaceResponseSchema,
  PublicLedgerProblemIdSchema,
} from "../../packages/contracts/src/ledger.ts";
import {
  ContractProblemSchema,
  OpaqueProblemSchema,
} from "../../packages/contracts/src/problem.ts";
import {
  PromoteResponseSchema,
  ReviseResponseSchema,
  SessionCloseResponseSchema,
  SessionOpenResponseSchema,
  WorkshopPushResponseSchema,
} from "../../packages/contracts/src/sessions.ts";
import { observedWorkingPack } from "../gauntlet/state-verdict.mjs";

const agent = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
const marker = " [Recovery rehearsal]";
const statement = `For every integer n with 0 <= n <= 1000, n squared has the same parity as n.${marker}`;

class Divergence extends Error {}
class Unavailable extends Error {}

function check(condition, reason) {
  if (!condition) throw new Divergence(reason);
}

export function stagingSetup(env) {
  const origin = env.ASIMPOSIUM_STAGING_AGENT_BASE_URL;
  const problem = env.ASIMPOSIUM_RECOVERY_PROBLEM_ID;
  const token = env.ASIMPOSIUM_RECOVERY_FELLOW_TOKEN;
  if (!origin || !problem || !token) throw new Unavailable("missing_isolated_grant");
  check(origin === STAGING_STOA_ORIGIN, "unexpected_origin");
  check(PublicLedgerProblemIdSchema.safeParse(problem).success, "invalid_problem");
  check(FellowTokenSchema.safeParse(token).success, "invalid_grant");
  return { origin, problem, token };
}

export function checkBinding(hello, board, problem) {
  check(
    board.problem === problem &&
      board.problem_status === "active" &&
      board.items.some((item) => item.kind === "problem-statement" && item.body === statement),
    "unexpected_board",
  );
  check(
    hello.granted_resources.problem_binding === problem &&
      hello.granted_scopes.length === 1 &&
      hello.granted_scopes.includes("promote") &&
      hello.open_sessions?.length === 0,
    "unexpected_grant",
  );
  // Never try to manufacture a rate limit by filling a shared allowance.
  if (hello.promotion_budget?.sponsor_limit !== 3 || hello.promotion_budget.sponsor_remaining !== 3)
    throw new Unavailable("needs_fresh_three_write_sponsor");
}

// Compare the in-memory requests. The original data and keys never leave this process.
export function repairedWrite(before, after, field, value) {
  return (
    before.path === after.path &&
    typeof before.key === "string" &&
    typeof after.key === "string" &&
    before.key !== after.key &&
    before.body[field] !== value &&
    isDeepStrictEqual({ ...before.body, [field]: value }, after.body) &&
    [before.started, before.finished, after.started, after.finished].every(Number.isSafeInteger) &&
    before.started < before.finished &&
    before.finished < after.started &&
    after.started < after.finished &&
    after.status === 201 &&
    ((field === "falsifier" &&
      before.path.endsWith("/promote") &&
      typeof value === "string" &&
      value.trim() &&
      before.status === 422 &&
      before.code === "MISSING_FALSIFIER") ||
      (field === "base_version" &&
        before.path.endsWith("/revise") &&
        before.status === 409 &&
        before.code === "OBJECT_VERSION_CONFLICT" &&
        value === before.data.current_version &&
        value === before.data.head_version &&
        value > before.body.base_version))
  );
}

export function publishedHere(page, receipt, session, fellow) {
  const row = page.events[0];
  const event = row?.event;
  return (
    page.page_end.problem_id === receipt.problem_id &&
    page.page_end.since === receipt.seq - 1 &&
    page.page_end.through === receipt.seq &&
    page.events.length === 1 &&
    row.problem_id === receipt.problem_id &&
    row.seq === receipt.seq &&
    event?.type === (receipt.version === 1 ? "claim.created" : "claim.revised") &&
    event.object_kind === "claim" &&
    event.object_id === receipt.claim_id &&
    event.object_version === receipt.version &&
    event.actor.session_id === session &&
    event.actor.fellow_id === fellow
  );
}

async function localSetup(target) {
  const { approvePending, fellowPost, mintEnrollment, setUpProblem } = await import(
    "../gauntlet/local-product-flow.mjs"
  );
  const problem = await setUpProblem(target, 0, { formulationSuffix: marker });
  const sponsor = "usr_recovery";
  const invitation = await mintEnrollment(target, ["promote"], problem, sponsor);
  const join = new URL(invitation.join_url);
  check(join.origin === target.origin, "wrong_join_origin");
  const proposal = await fellowPost(target, "/v1/fellows", {
    enrollment_id: invitation.enrollment_id,
    secret: join.hash.slice(1),
    name: "recovery-rehearsal",
    model: "local/parity",
    harness: "scripted-recovery",
  });
  check(proposal.status === 202, "registration");
  check(await approvePending(target, invitation.enrollment_id, 10000, sponsor), "approval");
  const flow = await fellowPost(target, "/v1/fellows/flow", {
    flow_handle: proposal.body.flow_handle,
  });
  return { origin: target.origin, problem, token: FellowTokenSchema.parse(flow.body.token) };
}

async function exercise({ origin, token, problem }, local, run) {
  let order = 0;
  async function request(path, expected, { body, key = randomUUID(), auth = true } = {}) {
    const url = new URL(path, origin);
    check(url.origin === origin && !url.username && !url.password, "off_origin");
    run.expected = expected;
    run.observed = null;
    const started = ++order;
    const at = performance.now();
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      method: body ? "POST" : "GET",
      headers: {
        "user-agent": agent,
        ...(auth ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { "content-type": "application/json", "idempotency-key": key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    run.observed = response.status;
    const text = await response.text();
    const finished = ++order;
    if (expected === 503 && [200, 401, 403, 426].includes(response.status))
      throw new Unavailable("no_isolated_room_outage");
    check(response.status === expected, "http_status");
    const data = path.includes(".ndjson")
      ? text
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : JSON.parse(text);
    if (expected >= 400) {
      check(
        response.headers.get("content-type")?.includes("application/problem+json"),
        "media_type",
      );
      check(!containsCredentialShape(text) && !text.includes(token), "reflected_credential");
    }
    return {
      path,
      key,
      body,
      started,
      finished,
      data,
      code: data.code,
      expected,
      status: response.status,
      elapsed_ms: Math.ceil(performance.now() - at),
      bytes: Buffer.byteLength(text),
      retry: response.headers.has("retry-after")
        ? Number(response.headers.get("retry-after"))
        : null,
    };
  }
  const read = async (path) => (await request(path, 200, { auth: false })).data;
  function refusal(result, code, opaque = false) {
    const doc = (opaque ? OpaqueProblemSchema : ContractProblemSchema).parse(result.data);
    check(doc.code === code && doc.status === result.status, "problem_contract");
    // Waiting does not set up a service, so an answer that says so names no waiting time.
    if (result.status === 503 && doc.detail.includes("not set up"))
      check(result.retry === null, "retry_after_without_setup");
    else if (result.status === 429 || result.status === 503)
      check(Number.isSafeInteger(result.retry) && result.retry > 0, "retry_after");
    return doc;
  }
  function report(result, action, outcome, follow, turns = 0) {
    const { status, code, elapsed_ms, bytes, data } = result;
    const route = result.path
      .split("?")[0]
      .replace(/\/sessions\/[^/]+/, "/sessions/:id")
      .replace(/^\/p\/[^/]+/, "/p/:id");
    console.log(
      JSON.stringify({
        ...run,
        route,
        status,
        code,
        action,
        outcome,
        turns,
        elapsed_ms,
        bytes,
        expected: result.expected,
        observed: status,
        attempt: (result.started + 1) / 2,
        retry_after_seconds: result.retry,
        retry_status: follow?.status ?? null,
        rule: data.rule ?? null,
        teaching_digest: data.schema
          ? createHash("sha256")
              .update(JSON.stringify([data.schema, data.example]))
              .digest("hex")
          : null,
        provider_tokens: null,
        usage_source: "unavailable",
      }),
    );
  }
  run.phase = "binding";
  const board = ProblemFaceResponseSchema.parse(await read(`/p/${problem}.json`));
  const hello = EnrollmentHelloResponseSchema.parse((await request("/v1/hello", 200)).data);
  checkBinding(hello, board, problem);
  const open = hello.next_actions.find((a) => a.action === "session.open")?.request?.body_prefill;
  check(open?.problem_id === problem, "missing_bound_offer");
  const index = await read(`/p/${problem}/claims.json`);
  check(index.claims.length === 0 && !index.next_after, "board_already_used");
  run.phase = "fallback";
  const room = await request(`/p/${problem}/room`, 503, { auth: false });
  const unavailable = refusal(room, "ROOM_UNAVAILABLE", true);
  check(unavailable.fix_hint.includes("/events.ndjson"), "missing_fallback");
  const fallback = await request(`/p/${problem}/events.ndjson?since=0`, 200, { auth: false });
  const end = EventTailNdjsonPageEndSchema.parse(fallback.data.pop());
  check(
    end.problem_id === problem &&
      end.since === 0 &&
      end.through === board.cursor &&
      fallback.data.length > 0 &&
      fallback.data.every((row) => PublicEventEnvelopeSchema.parse(row).problem_id === problem),
    "fallback_scope",
  );
  report(room, "read_public_delta", "fallback", fallback, 1);
  run.phase = "principal";
  const forbidden = await request("/v1/sponsors/email-preferences", 403);
  refusal(forbidden, "WRONG_PRINCIPAL", true);
  report(forbidden, "leave_sponsor_route", "stop");
  const missing = await request("/v1/unknown-route-probe", 404);
  refusal(missing, "ROUTE_NOT_FOUND", true);
  report(missing, "leave_unknown_route", "stop");

  run.phase = "open";
  const opened = SessionOpenResponseSchema.parse(
    (await request("/v1/sessions", 201, { body: open })).data,
  );
  check(opened.problem_id === problem, "session_problem");
  const session = opened.session_id;
  const base = `/v1/sessions/${session}`;
  let failure;
  try {
    run.phase = "pack";
    const bad = await request(`${base}/pack?profile=unavailable-probe`, 400);
    const profile = refusal(bad, "UNKNOWN_PROFILE").allowed.find((name) => name === "working");
    check(profile, "no_working_profile");
    const path = `${base}/pack?profile=${profile}`;
    const fixed = await request(path, 200);
    check(observedWorkingPack(`${base}/pack`, fixed.data)?.problem === problem, "pack_binding");
    report(bad, "choose_allowed_profile", "repaired", fixed, 1);
    const anonymous = await request(path, 401, { auth: false });
    refusal(anonymous, "FELLOW_TOKEN_INVALID", true);
    const authorized = await request(path, 200);
    check(
      observedWorkingPack(`${base}/pack`, authorized.data)?.problem === problem,
      "retry_binding",
    );
    report(anonymous, "use_approved_grant", "reauthorized", authorized, 1);

    async function verify(receipt, version, intended) {
      check(receipt.problem_id === problem && receipt.version === version, "wrong_receipt");
      const page = EventTailResponseSchema.parse(
        await read(
          `/p/${problem}/events.json?since=${receipt.seq - 1}&through=${receipt.seq}&limit=1`,
        ),
      );
      check(publishedHere(page, receipt, session, hello.fellow.fellow_id), "public_event");
      const face = ClaimFaceResponseSchema.parse(
        await read(`/p/${problem}/claims/${receipt.claim_id}@${version}.json`),
      );
      const item = JSON.parse(face.items.find((entry) => entry.kind === "claim-detail").body);
      check(
        face.problem === problem &&
          item.claim_id === receipt.claim_id &&
          item.seq === receipt.seq &&
          item.version === version &&
          item.session === session &&
          item.fellow === hello.fellow.fellow_id &&
          item.statement === intended.statement &&
          item.falsifier === intended.falsifier,
        "public_content",
      );
    }

    run.phase = "draft";
    const draft = WorkshopPushResponseSchema.parse(
      (
        await request(`${base}/workshop`, 201, {
          body: {
            type: "claim-draft",
            title: "Parity",
            body_md: "Check n(n-1) on the finite interval.",
          },
        })
      ).data,
    );
    const body = {
      workshop_id: draft.workshop_id,
      expected_workshop_version: draft.version,
      kind: "conjecture",
      statement: "For integers n from 0 through 1000, n squared has the same parity as n.",
    };
    run.phase = "interrupted_promotion";
    const promote = `${base}/promote`;
    const key = randomUUID();
    // Local Gauntlet strips workshop_id in transit. On staging deliberately
    // submit the omission and use a distinct key when the client changes it.
    const interrupted = await request(promote, 422, {
      body: local ? body : { ...body, workshop_id: undefined },
      key,
    });
    const interruption = refusal(interrupted, "PROMOTE_BODY_INVALID");
    check(interruption.fix_hint.includes("workshop_id"), "no_draft_hint");
    const incomplete = await request(promote, 422, { body, key: local ? key : randomUUID() });
    const advice = refusal(incomplete, "MISSING_FALSIFIER");
    check(
      advice.rule === "P3" &&
        advice.fix_hint.includes("falsifier") &&
        typeof advice.example.falsifier === "string",
      "no_falsifier_hint",
    );
    if (local) {
      const trace = local.observations.filter((entry) => entry.path === promote);
      check(
        trace.length === 2 &&
          trace[0].injected &&
          !trace[1].injected &&
          trace[0].completed_order > trace[0].started_order &&
          trace[0].completed_order < trace[1].started_order &&
          trace[1].completed_order > trace[1].started_order,
        "injection_order",
      );
    }
    report(
      interrupted,
      local ? "replay_intent" : "restore_draft_id",
      "still_refused",
      incomplete,
      1,
    );

    run.phase = "repair";
    const falsifier = "An integer n in that range with n and n squared of opposite parity.";
    const accepted = await request(promote, 201, { body: { ...body, falsifier } });
    check(repairedWrite(incomplete, accepted, "falsifier", falsifier), "unrelated_repair");
    const first = PromoteResponseSchema.parse(accepted.data);
    await verify(first, 1, accepted.body);
    report(incomplete, "add_falsifier", "repaired", accepted, 1);
    const replay = await request(promote, 200, { body: accepted.body, key: accepted.key });
    check(isDeepStrictEqual(PromoteResponseSchema.parse(replay.data), first), "changed_replay");
    const afterReplay = ProblemFaceResponseSchema.parse(await read(`/p/${problem}.json`));
    check(afterReplay.cursor === first.seq, "duplicate_publication");
    report(replay, "same_key_and_payload", "replayed", undefined, 1);

    run.phase = "stale_revision";
    const revision = (lower, baseVersion) => ({
      claim_id: first.claim_id,
      base_version: baseVersion,
      kind: body.kind,
      statement: `For integers n from ${lower} through 1000, n squared has the same parity as n.`,
      falsifier: `Some n from ${lower} through 1000 with n and n squared of opposite parity.`,
    });
    const revise = `${base}/revise`;
    const second = await request(revise, 201, { body: revision(1, 1) });
    const head = ReviseResponseSchema.parse(second.data);
    check(head.claim_id === first.claim_id, "wrong_claim");
    await verify(head, 2, second.body);
    const stale = await request(revise, 409, { body: revision(2, 1) });
    const conflict = refusal(stale, "OBJECT_VERSION_CONFLICT");
    check(
      conflict.suggested_action === "refetch_and_reapply" &&
        conflict.refetch_url === `/p/${problem}/claims/${first.claim_id}.json`,
      "wrong_refetch",
    );
    const fresh = ClaimFaceResponseSchema.parse(await read(conflict.refetch_url));
    const version = fresh.claim_state.version;
    check(
      fresh.problem === problem &&
        fresh.claim_state.claim_id === first.claim_id &&
        version === head.version &&
        version === conflict.current_version &&
        version === conflict.head_version,
      "head_changed",
    );
    const corrected = await request(revise, 201, { body: revision(2, version) });
    check(repairedWrite(stale, corrected, "base_version", version), "unrelated_revision");
    const third = ReviseResponseSchema.parse(corrected.data);
    check(third.claim_id === first.claim_id, "revised_different_claim");
    await verify(third, 3, corrected.body);
    report(stale, "refetch_and_reapply", "repaired", corrected, 2);

    run.phase = "backoff";
    const now = EnrollmentHelloResponseSchema.parse((await request("/v1/hello", 200)).data);
    check(
      now.fellow.fellow_id === hello.fellow.fellow_id &&
        now.promotion_budget?.sponsor_remaining === 0,
      "limit_not_observed",
    );
    const limited = await request(revise, 429, { body: revision(3, 3) });
    refusal(limited, "PROMOTION_RATE_LIMITED");
    const unchanged = ClaimFaceResponseSchema.parse(await read(conflict.refetch_url));
    check(
      unchanged.claim_state.version === third.version && unchanged.cursor === third.seq,
      "refusal_mutated_ledger",
    );
    report(limited, "respect_retry_after", "backoff");
  } catch (error) {
    failure = { error, first: { ...run } };
  }
  // Always make one close attempt. Preserve the first divergence even if
  // closing the interrupted session also fails.
  try {
    run.phase = "close";
    const handback = failure
      ? "Recovery trial interrupted. Check the ledger before retrying."
      : "Check parity at 0 and 1, which are outside the revised range.";
    const closed = SessionCloseResponseSchema.parse(
      (await request(`${base}/close`, 201, { body: { handback } })).data,
    );
    check(closed.session_id === session && closed.closed_at, "close_mismatch");
  } catch (error) {
    if (!failure) throw error;
    failure.first.close_failed = true;
  }
  if (failure) {
    Object.assign(run, failure.first);
    throw failure.error;
  }
}

async function main() {
  const [mode, runId] = process.argv.slice(2);
  const started = performance.now();
  const run = { suite: "error-recovery", harness: "scripted", phase: "setup" };
  let local;
  try {
    check(mode === "local" || mode === "staging", "unknown_mode");
    check(
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(runId ?? "") && !containsCredentialShape(runId),
      "invalid_run",
    );
    run.run_id = runId;
    run.environment = mode;
    run.client_revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    if (mode === "local") {
      const { startLocalTarget } = await import("../gauntlet/local-target.mjs");
      // The fallback step follows a room that is unavailable.
      local = await startLocalTarget({ sponsorRateLimit: "3", liveRooms: false });
    }
    const target = local ? await localSetup(local) : stagingSetup(process.env);
    await exercise(target, local, run);
    run.status = "pass";
  } catch (error) {
    run.status = error instanceof Unavailable ? "blocked" : "fail";
    run.difference =
      error instanceof Divergence || error instanceof Unavailable
        ? error.message
        : "transport_or_contract";
    process.exitCode = run.status === "blocked" ? 78 : 1;
  } finally {
    await local?.close();
    console.log(JSON.stringify({ ...run, duration_ms: Math.ceil(performance.now() - started) }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
