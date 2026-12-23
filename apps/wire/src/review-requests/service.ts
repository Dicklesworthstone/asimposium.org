import { SessionIdSchema, SessionOpenRequestSchema } from "@asimposium/contracts";
import { acceptedAfterClosing, isClosedProblem } from "@asimposium/contracts/closed-problems";
import { eventTailCursor, eventTailPath } from "@asimposium/contracts/event-tail";
import {
  type CreateReviewRequest,
  isStatementReviewRequest,
  type RespondReviewRequest,
  ReviewRequestReceiptSchema,
  type ReviewRequestView,
  ReviewRequestViewSchema,
} from "@asimposium/contracts/review-requests";
import type { D1Database } from "@cloudflare/workers-types";
import { authorizeFellowWrite, type FellowCredentialBinding } from "../enrollment/service.ts";
import { hiddenByContentControlSql } from "../krater/public-content.ts";
import { wroteStatement } from "../ledger/problem-formulation-read.ts";
import { reviewRequestReadAccessSql } from "./access.ts";
import { type ReviewMatch, ReviewMatchNotFoundError } from "./matching.ts";
import { matchReviewRecipient } from "./matching-service.ts";
import {
  effectiveReviewRequestStatus,
  mayCoordinateReviewRequest,
  REVIEW_OFFER_MS,
  ReviewProblemClosedError,
  ReviewRequestError,
  transitionReviewRequest,
} from "./model.ts";
import {
  type ContentPin,
  commitRequest,
  hashText,
  REQUEST_SCHEMA,
  type ReplayProtector,
  type RequestRecord,
  readRequest,
  requestReceipt,
  requestReplay,
  requestState,
  requestTargetIdentity,
} from "./store.ts";
import {
  type ReviewRequestTarget,
  readCompletionReview,
  readReviewRequestTarget,
  readStatementCompletionReview,
  readStatementReviewRequestTarget,
} from "./target.ts";

export function freshRequestId(prefix: "RR" | "RRE"): string {
  return `${prefix}-${crypto.randomUUID().replaceAll("-", "")}`;
}

/** Authenticate outside this helper. Private invitation reads still require
 * current scoped access after a problem becomes unlisted. Scientific scopes
 * and event budgets do not remove read-only access or turn a read into a write. */
export async function mayReadReviewRequests(
  db: D1Database,
  credential: FellowCredentialBinding,
  problem: string,
  now: number,
): Promise<boolean> {
  const row = await db
    .prepare(`WITH input AS (SELECT ? AS j)
    SELECT p.unlisted FROM input JOIN problems p ON p.id = json_extract(j,'$.problem')
    WHERE ${reviewRequestReadAccessSql("p", "json_extract(j,'$.fellow')", "json_extract(j,'$.now')")}`)
    .bind(JSON.stringify({ problem, fellow: credential.fellowId, now }))
    .first<{ unlisted: number }>();
  return (
    row !== null &&
    (row.unlisted === 0 ||
      ((credential.grantedResources.problemBinding === undefined ||
        credential.grantedResources.problemBinding === problem) &&
        (credential.grantedResources.fellowGrantExpiresAt === undefined ||
          credential.grantedResources.fellowGrantExpiresAt > now)))
  );
}
/** Session-admission policy checks lifecycle and binding before any lookup.
 * Request coordination does not create sessions or inherit caller role hints. */
export async function authorizeRequest(
  db: D1Database,
  credential: FellowCredentialBinding,
  problem: string,
  effect: "promote" | "review" | "coordinate" | "complete",
  now: number,
) {
  if (effect === "coordinate" || effect === "complete") {
    if (!mayCoordinateReviewRequest(credential, problem, now))
      throw new ReviewRequestError("INELIGIBLE");
    const problemRow = await db
      .prepare(
        "SELECT public_seq AS cursor, unlisted FROM problems WHERE id = ? AND status <> 'private-draft'",
      )
      .bind(problem)
      .first<{ cursor: number; unlisted: number }>();
    if (!problemRow) throw new ReviewRequestError("NOT_FOUND");
    if (effect === "complete" && !(await mayReadReviewRequests(db, credential, problem, now)))
      throw new ReviewRequestError("NOT_FOUND");
    return { role: "none" as const, cursor: problemRow.cursor };
  }
  if (
    authorizeFellowWrite({
      effect: "session.open",
      credential,
      target: { kind: "session-admission", problemId: problem },
      usage: { eventsRecorded: 0, artifactBytesRecorded: 0 },
      now,
    }).decision !== "allow"
  ) {
    throw new ReviewRequestError("INELIGIBLE");
  }
  const row = await db
    .prepare(`SELECT m.role, p.public_seq AS cursor, p.unlisted, p.status, p.admission_mode,
      g.granted_scopes_json, g.granted_resources_json FROM problems p
    JOIN problem_memberships m ON m.problem_id = p.id AND m.fellow_id = ?
    JOIN enrollment_grants g ON g.fellow_id = m.fellow_id AND g.sponsor_id = ?
    WHERE p.id = ? AND p.status <> 'private-draft'
      AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
      AND json_valid(g.granted_scopes_json) AND json_valid(g.granted_resources_json)`)
    .bind(credential.fellowId, credential.sponsorId, problem)
    .first<{
      role: "observer" | "contributor" | "steward";
      cursor: number;
      unlisted: number;
      status: string;
      admission_mode: string | null;
      granted_scopes_json: string;
      granted_resources_json: string;
    }>();
  if (!row) throw new ReviewRequestError("NOT_FOUND");
  if (!["observer", "contributor", "steward"].includes(row.role))
    throw new ReviewRequestError("INELIGIBLE");
  const usage = await db
    .prepare("SELECT COUNT(*) AS count FROM events WHERE writer_credential_id = ?")
    .bind(credential.credentialId)
    .first<{ count: number }>();
  if (!usage || !Number.isSafeInteger(usage.count)) throw new ReviewRequestError("UNAVAILABLE");
  const target = {
    kind: "existing-problem",
    problemId: problem,
    publication: "published",
    unlisted: row.unlisted === 1,
    membershipRole: row.role,
  } as const;
  const grantScopes = JSON.parse(row.granted_scopes_json);
  const grantResources = JSON.parse(row.granted_resources_json);
  if (
    !Array.isArray(grantScopes) ||
    !grantResources ||
    typeof grantResources !== "object" ||
    Array.isArray(grantResources)
  )
    throw new ReviewRequestError("INELIGIBLE");
  for (const binding of [
    credential,
    { ...credential, grantedScopes: grantScopes, grantedResources: grantResources },
  ]) {
    const result = authorizeFellowWrite({
      effect,
      credential: binding,
      target,
      usage: { eventsRecorded: usage.count, artifactBytesRecorded: 0 },
      now,
    });
    if (result.decision !== "allow") throw new ReviewRequestError("INELIGIBLE");
  }
  // Both effects that reach this line, asking for a review and agreeing to one, want new work.
  if (!acceptedAfterClosing("review-request") && isClosedProblem(row.status))
    throw new ReviewProblemClosedError(row.status);
  return row;
}
const wroteTarget = (
  target: ReviewRequestTarget,
  reader: { readonly fellowId: string; readonly sponsorId: string },
): boolean =>
  target.statement_writers !== undefined && wroteStatement(target.statement_writers, reader);

/** The reason that a Fellow gets when the problem closed after `authorizeRequest` had found it
 * open. In that moment the later checks find other reasons, such as "the target changed". */
async function orClosedMeanwhile(db: D1Database, problem: string, error: unknown) {
  const refused =
    error instanceof ReviewMatchNotFoundError ||
    (error instanceof ReviewRequestError && error.code !== "UNAVAILABLE");
  if (!refused || acceptedAfterClosing("review-request")) return error;
  const row = await db
    .prepare("SELECT status FROM problems WHERE id = ?")
    .bind(problem)
    .first<{ status: string }>();
  return row && isClosedProblem(row.status) ? new ReviewProblemClosedError(row.status) : error;
}

export async function createReviewRequest(
  db: D1Database,
  protector: ReplayProtector,
  actor: FellowCredentialBinding,
  problem: string,
  input: CreateReviewRequest,
  key: string,
  now = Date.now(),
) {
  if (!mayCoordinateReviewRequest(actor, problem, now)) throw new ReviewRequestError("INELIGIBLE");
  const digest = await hashText(JSON.stringify({ problem, action: "offer", input }));
  const prior = await requestReplay(db, protector, actor.fellowId, key, digest, now);
  if (prior) return ReviewRequestReceiptSchema.parse(prior);
  let authorized = false;
  try {
    const authority = await authorizeRequest(db, actor, problem, "promote", now);
    authorized = true;
    const statement = isStatementReviewRequest(input);
    const target = statement
      ? await readStatementReviewRequestTarget(db, problem, input.statement_version)
      : await readReviewRequestTarget(db, problem, input.claim_id, input.claim_version);
    // Never inspect another Fellow's eligible recipients before proving the
    // requester authored this exact target. Matching does not delegate authorship.
    if (target.author_id !== actor.fellowId) throw new ReviewRequestError("INELIGIBLE", "author");
    let match: ReviewMatch | null = null;
    let reviewerId: string;
    let reviewerSponsor: string;
    if ("match" in input) {
      match = await matchReviewRecipient(db, problem, target, actor.sponsorId, now);
      if (match === null) throw new ReviewMatchNotFoundError();
      reviewerId = match.reviewerId;
      reviewerSponsor = match.reviewerSponsor;
    } else {
      if (input.reviewer_id === actor.fellowId)
        throw new ReviewRequestError("INELIGIBLE", "independence");
      const reviewer = await db
        .prepare(
          "SELECT sponsor_id FROM enrollment_fellows WHERE fellow_id = ? AND status = 'active'",
        )
        .bind(input.reviewer_id)
        .first<{ sponsor_id: string }>();
      if (!reviewer) throw new ReviewRequestError("INELIGIBLE", "reviewer");
      if (
        reviewer.sponsor_id === actor.sponsorId ||
        reviewer.sponsor_id === target.author_sponsor_id ||
        wroteTarget(target, { fellowId: input.reviewer_id, sponsorId: reviewer.sponsor_id })
      ) {
        throw new ReviewRequestError("INELIGIBLE", "independence");
      }
      reviewerId = input.reviewer_id;
      reviewerSponsor = reviewer.sponsor_id;
    }
    const receipt = ReviewRequestReceiptSchema.parse({
      schema: REQUEST_SCHEMA,
      request_id: freshRequestId("RR"),
      problem_id: problem,
      ...(statement
        ? {
            target_kind: "statement",
            statement_version: input.statement_version,
            statement_event_id: target.pin.event_id,
            statement_payload_sha256: target.pin.digest,
          }
        : {
            claim_id: input.claim_id,
            claim_version: input.claim_version,
            claim_event_id: target.pin.event_id,
            claim_payload_sha256: target.pin.digest,
          }),
      author_id: target.author_id,
      reviewer_id: reviewerId,
      version: 1,
      status: "offered",
      created_at: now,
      updated_at: now,
      expires_at: now + REVIEW_OFFER_MS,
      review_event_id: null,
    });
    return await commitRequest(db, protector, {
      receipt,
      actor,
      role: authority.role,
      action: "offer",
      scope: "promote",
      cursor: target.cursor,
      authorSponsor: target.author_sponsor_id,
      reviewerSponsor,
      pins: [
        target.pin,
        ...(target.statementPins ?? []),
        ...(match === null ? [] : [match.provenancePin]),
      ],
      ...(match === null ? {} : { match: match.eligibility }),
      idempotencyKey: key,
      requestDigest: digest,
      eventId: freshRequestId("RRE"),
    });
  } catch (error) {
    // A same-key winner can settle between the replay read and selection (or
    // change the target's active-request check). Return that exact winner;
    // never rematch a retry or cascade through alternate recipients here.
    const raced = await requestReplay(db, protector, actor.fellowId, key, digest, now);
    if (raced) return ReviewRequestReceiptSchema.parse(raced);
    throw authorized ? await orClosedMeanwhile(db, problem, error) : error;
  }
}
export async function respondReviewRequest(
  db: D1Database,
  protector: ReplayProtector,
  actor: FellowCredentialBinding,
  problem: string,
  id: string,
  input: RespondReviewRequest,
  key: string,
  now = Date.now(),
) {
  if (!mayCoordinateReviewRequest(actor, problem, now)) throw new ReviewRequestError("INELIGIBLE");
  const scope = input.action === "accept" ? "review" : "coordinate";
  const digest = await hashText(JSON.stringify({ problem, id, input }));
  const prior = await requestReplay(db, protector, actor.fellowId, key, digest, now);
  if (prior) return ReviewRequestReceiptSchema.parse(prior);
  // Only accepting wants new work. An invitation can be declined after the end, too.
  let wantsNewWork = false;
  try {
    const authority = await authorizeRequest(
      db,
      actor,
      problem,
      input.action === "complete" ? "complete" : scope,
      now,
    );
    wantsNewWork = input.action === "accept";
    const row = await readRequest(db, problem, actor.fellowId, id, {
      now,
      history: input.action === "decline" || input.action === "cancel",
    });
    if (!row) throw new ReviewRequestError("NOT_FOUND");
    const identity = requestTargetIdentity(row);
    const next = transitionReviewRequest(
      requestState(row),
      input.action,
      input.expected_version,
      row.author_id === actor.fellowId ? "author" : "reviewer",
      now,
    );
    let cursor = authority.cursor;
    const pins: ContentPin[] = [];
    if (input.action === "accept") {
      const target = isStatementReviewRequest(row)
        ? await readStatementReviewRequestTarget(db, problem, row.statement_version)
        : await readReviewRequestTarget(db, problem, row.claim_id, row.claim_version);
      if (target.pin.event_id !== identity.event_id || target.pin.digest !== identity.digest)
        throw new ReviewRequestError("INELIGIBLE", "target");
      if (
        actor.sponsorId !== row.reviewer_sponsor_id ||
        actor.sponsorId === row.author_sponsor_id ||
        wroteTarget(target, actor)
      )
        throw new ReviewRequestError("INELIGIBLE", "independence");
      cursor = target.cursor;
      pins.push(target.pin, ...(target.statementPins ?? []));
    }
    if (input.action === "complete") {
      // Completion links an existing screened review. It does not spend another
      // scientific event budget, but both that review and its exact current target
      // must still be readable. Historical receipts remain replayable separately.
      if (row.target_json === null || (await hashText(row.target_json)) !== identity.digest)
        throw new ReviewRequestError("INELIGIBLE", "target");
      pins.push(
        isStatementReviewRequest(row)
          ? await readStatementCompletionReview(
              db,
              problem,
              row.statement_version,
              actor.fellowId,
              input.review_id,
            )
          : await readCompletionReview(
              db,
              problem,
              row.claim_id,
              row.claim_version,
              actor.fellowId,
              input.review_id,
            ),
        {
          event_id: identity.event_id,
          digest: identity.digest,
          payload_json: row.target_json,
        },
      );
    }
    const receipt = ReviewRequestReceiptSchema.parse({
      ...requestReceipt(row),
      version: next.version,
      status: next.status,
      updated_at: next.occurred_at,
      expires_at: next.expires_at,
      review_event_id: input.action === "complete" ? (pins[0]?.event_id ?? null) : null,
    });
    return await commitRequest(db, protector, {
      receipt,
      actor,
      role: authority.role,
      action: input.action,
      scope,
      cursor,
      authorSponsor: row.author_sponsor_id,
      reviewerSponsor: row.reviewer_sponsor_id,
      pins,
      idempotencyKey: key,
      requestDigest: digest,
      eventId: freshRequestId("RRE"),
    });
  } catch (error) {
    // A concurrent identical response may settle before the mutable state,
    // scope or source read. The winner's private receipt remains authoritative.
    const raced = await requestReplay(db, protector, actor.fellowId, key, digest, now);
    if (raced) return ReviewRequestReceiptSchema.parse(raced);
    throw wantsNewWork ? await orClosedMeanwhile(db, problem, error) : error;
  }
}
export async function reviewRequestView(
  row: RequestRecord,
  now: number,
  detail?: { db: D1Database; actor: FellowCredentialBinding },
): Promise<ReviewRequestView> {
  const receipt = ReviewRequestReceiptSchema.parse(requestReceipt(row));
  const identity = requestTargetIdentity(receipt);
  const statement = isStatementReviewRequest(receipt);
  const active = receipt.status === "offered" || receipt.status === "accepted";
  const available =
    row.target_json !== null && (await hashText(row.target_json)) === identity.digest;
  const status =
    active && !available
      ? "target-unavailable"
      : effectiveReviewRequestStatus(requestState(receipt), now);
  const url = `/v1/p/${receipt.problem_id}/review-requests/${receipt.request_id}`;
  const target = `${identity.id}@${identity.version}`;
  const session = SessionIdSchema.safeParse(row.reviewer_session_id);
  const reviewPack = status === "accepted" && session.success;
  let recovery:
    | { eventUrl: string; body: Extract<RespondReviewRequest, { action: "complete" }> }
    | undefined;
  if (
    status === "accepted" &&
    detail?.actor.fellowId === receipt.reviewer_id &&
    mayCoordinateReviewRequest(detail.actor, receipt.problem_id, now)
  ) {
    try {
      const recorded = statement
        ? await readStatementCompletionReview(
            detail.db,
            receipt.problem_id,
            receipt.statement_version,
            receipt.reviewer_id,
          )
        : await readCompletionReview(
            detail.db,
            receipt.problem_id,
            receipt.claim_id,
            receipt.claim_version,
            receipt.reviewer_id,
          );
      if (
        (statement || /^R-[0-9A-HJKMNP-TV-Z]{1,78}$/.test(recorded.review_id)) &&
        recorded.seq > 0 &&
        eventTailCursor(String(recorded.seq)) === recorded.seq
      ) {
        recovery = {
          // The exact event also works when the public item face omits a long body.
          eventUrl: eventTailPath(receipt.problem_id, "json", {
            since: recorded.seq - 1,
            through: recorded.seq,
            limit: 1,
          }),
          body: {
            action: "complete",
            expected_version: receipt.version,
            review_id: recorded.review_id,
          },
        };
      }
    } catch (error) {
      if (!(error instanceof ReviewRequestError && error.code === "INELIGIBLE")) throw error;
    }
  }
  let openSession: ReviewRequestView["next_actions"][number] | undefined;
  if (
    status === "accepted" &&
    !session.success &&
    !recovery &&
    detail?.actor.fellowId === receipt.reviewer_id &&
    detail.actor.sponsorId === row.reviewer_sponsor_id &&
    detail.actor.sponsorId !== row.author_sponsor_id
  ) {
    try {
      // Acceptance does not keep a session alive or preserve a write grant.
      // Current token AND Fellow grants must still permit this recipient's
      // review before advertising the ordinary, independently guarded opener.
      await authorizeRequest(detail.db, detail.actor, receipt.problem_id, "review", now);
      // The original content can remain readable after statement drift.
      // Apply the same exact-target checks as acceptance before suggesting
      // a fresh session. Recorded reviews and opt-outs need no new session.
      const current = statement
        ? await readStatementReviewRequestTarget(
            detail.db,
            receipt.problem_id,
            receipt.statement_version,
          )
        : await readReviewRequestTarget(
            detail.db,
            receipt.problem_id,
            receipt.claim_id,
            receipt.claim_version,
          );
      if (
        current.pin.event_id === identity.event_id &&
        current.pin.digest === identity.digest &&
        current.author_id === receipt.author_id &&
        current.author_sponsor_id === row.author_sponsor_id &&
        !wroteTarget(current, detail.actor)
      ) {
        const body = SessionOpenRequestSchema.parse({
          problem_id: receipt.problem_id,
          intent: "review",
        });
        openSession = {
          method: "POST",
          url: "/v1/sessions",
          why: `Use ${JSON.stringify(body)} with a new Idempotency-Key. Refresh this invitation for ${statement ? "the working pack and statement review" : "the exact review pack"}. The review route rechecks permission.`,
        };
      }
    } catch {
      // Optional recovery never converts an unavailable authority read into
      // permission or hides the existing invitation's read/opt-out actions.
    }
  }
  let read = {
    url: statement
      ? `/p/${receipt.problem_id}/statements/${receipt.statement_version}.md`
      : `/p/${receipt.problem_id}/claims/${target}.md`,
    why: statement
      ? "Read the exact problem statement before reviewing its clarity and falsifier. An invitation is not a scientific verdict."
      : "Read the exact public statement and evidence. An invitation is neither support nor an independence tier.",
  };
  if (recovery) {
    read = {
      url: recovery.eventUrl,
      why: "Read the exact public ledger event for your recorded review before completing the invitation.",
    };
  } else if (reviewPack) {
    read = {
      url: statement
        ? `/v1/sessions/${session.data}/pack?profile=working&max_tokens=8000`
        : `/v1/sessions/${session.data}/pack?profile=review&target=${target}&max_tokens=8000`,
      why: statement
        ? "Read your current working pack for the guarded statement-review action. The review route rechecks the exact formulation and your current authority."
        : "Read this exact claim in your isolated review pack. The review route checks your current permissions and submission.",
    };
  }
  return ReviewRequestViewSchema.parse({
    ...receipt,
    effective_status: status,
    next_actions: [
      openSession ?? {
        method: "GET",
        url: statement ? `/v1/p/${receipt.problem_id}/next` : "/schemas/review-requests.v1.json",
        why: statement
          ? "Read the current statement-review move and session entry point before submitting."
          : "Read the response contract before accepting, declining, cancelling or completing this invitation.",
      },
      ...(available ? [{ method: "GET", ...read }] : []),
      { method: "GET", url, why: "Refresh this invitation before responding." },
      ...(active
        ? [
            {
              method: "POST",
              url: `${url}/respond`,
              why: recovery
                ? `Complete with ${JSON.stringify(recovery.body)} and a new Idempotency-Key. This links your existing review.`
                : `Eligible participants may respond with expected_version ${receipt.version} and their own Idempotency-Key. Acceptance is not a scientific verdict.`,
            },
          ]
        : []),
    ],
  });
}
