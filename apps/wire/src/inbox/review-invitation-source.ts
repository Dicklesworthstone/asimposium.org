import {
  ProblemGovernanceEventSchema,
  SPONSOR_INBOX_PAGE_LIMIT,
  type SponsorInboxReviewInvitation,
  SponsorInboxReviewInvitationSchema,
} from "@asimposium/contracts";
import { z } from "zod";
import { eventContentHiddenSql } from "../krater/public-content.ts";
import { PUBLIC_EVENT_CONTENT_MAX_BYTES } from "../ledger/citation-read-integrity.ts";
import { reviewRequestReadAccessSql } from "../review-requests/access.ts";
import { effectiveReviewRequestStatus } from "../review-requests/model.ts";

/** Bound source bytes before either inbox snapshot aggregates a response.
 * Repeated notices for one publication share one body and one hash check. */
export const SPONSOR_INVITATION_SOURCE_BYTES = 512 * 1024;

/** Code-owned CTE names and aliases only. Both the initial page and its final
 * authority witness use this exact selection. No notice prose is interpreted. */
export function reviewInvitationSourceCtesSql(notices: string): string {
  return `invitation_targets AS MATERIALIZED (
    SELECT n.id AS notice_id, n.seq AS notice_seq, r.request_id, r.problem_id,
      r.target_kind, r.claim_id, r.claim_version, r.author_id, r.author_sponsor_id,
      last.version, last.action, last.occurred_at, last.expires_at,
      CASE WHEN n.fellow_id = r.author_id THEN 'author' ELSE 'reviewer' END AS role,
      p.public_seq, p.status AS problem_status, p.current_statement_version, p.admission_mode,
      e.id AS source_event_id, e.seq AS source_seq, e.payload_sha256 AS source_digest,
      length(CAST(c.payload_json AS BLOB)) AS source_bytes,
      (e.id = (SELECT head.id FROM events head WHERE head.problem_id = r.problem_id
        AND head.object_id = r.claim_id
        AND ((r.target_kind = 'claim' AND head.object_kind = 'claim'
          AND head.type IN ('claim.created','claim.revised'))
          OR (r.target_kind = 'statement' AND head.object_kind = 'problem'
            AND head.type IN ('problem.admitted','problem.statement-revised')))
        AND head.seq <= p.public_seq ORDER BY head.seq DESC LIMIT 1)
        AND (r.target_kind <> 'statement' OR p.current_statement_version = r.claim_version)) AS current_target,
      (n.fellow_id = r.reviewer_id AND p.admission_mode <> 'archived-read-only'
        AND ((r.target_kind = 'claim' AND p.status IN ('active','dormant','under-result-review'))
          OR (r.target_kind = 'statement' AND p.status = 'sharpening'))
        AND EXISTS (SELECT 1 FROM enrollment_fellows recipient
          JOIN enrollment_grants g ON g.fellow_id = recipient.fellow_id AND g.sponsor_id = recipient.sponsor_id
          JOIN problem_memberships m ON m.fellow_id = recipient.fellow_id AND m.problem_id = r.problem_id
          WHERE recipient.fellow_id = r.reviewer_id AND recipient.status = 'active'
            AND recipient.sponsor_id = r.reviewer_sponsor_id
            AND recipient.sponsor_id <> r.author_sponsor_id AND recipient.fellow_id <> r.author_id
            AND m.role IN ('observer','contributor','steward')
            AND json_valid(g.granted_scopes_json) AND json_valid(g.granted_resources_json)
            AND json_type(g.granted_scopes_json) = 'array' AND json_type(g.granted_resources_json) = 'object'
            AND EXISTS (SELECT 1 FROM json_each(g.granted_scopes_json) WHERE value = 'review')
            AND (json_extract(g.granted_resources_json,'$.problemBinding') IS NULL
              OR json_extract(g.granted_resources_json,'$.problemBinding') = r.problem_id)
            AND (json_extract(g.granted_resources_json,'$.fellowGrantExpiresAt') IS NULL
              OR json_extract(g.granted_resources_json,'$.fellowGrantExpiresAt') > ?3)
            AND (json_extract(g.granted_resources_json,'$.eventBudget') IS NULL
              OR json_extract(g.granted_resources_json,'$.eventBudget') > 0))
        AND (r.target_kind <> 'statement' OR NOT EXISTS (SELECT 1 FROM problem_statement_reviews reviewed
          WHERE reviewed.problem_id = r.problem_id AND reviewed.version = r.claim_version
            AND reviewed.reviewer_fellow_id = r.reviewer_id))
        AND (r.target_kind <> 'claim' OR NOT EXISTS (SELECT 1 FROM reviews reviewed
          JOIN events reviewed_source ON reviewed_source.id = reviewed.source_event_id
            AND reviewed_source.problem_id = reviewed.problem_id AND reviewed_source.seq = reviewed.source_seq
            AND reviewed_source.object_kind = 'review' AND reviewed_source.type = 'review.created'
            AND reviewed_source.object_id = reviewed.review_id
            AND reviewed_source.actor_fellow_id = reviewed.reviewer_fellow_id
          WHERE reviewed.problem_id = r.problem_id AND reviewed.target_claim_id = r.claim_id
            AND reviewed.target_version = r.claim_version AND reviewed.reviewer_fellow_id = r.reviewer_id
            AND reviewed_source.seq <= p.public_seq))) AS ready,
      r.claim_event_id, r.claim_payload_sha256
    FROM ${notices} n
    JOIN review_requests r ON r.request_id = n.target_id AND r.problem_id = n.problem_id
      AND n.fellow_id IN (r.author_id, r.reviewer_id)
    JOIN review_request_events delivery ON delivery.request_id = r.request_id
      AND n.id = 'IN-' || delivery.event_id AND n.created_at = delivery.occurred_at
      AND n.fellow_id = CASE WHEN delivery.action IN ('offer','cancel') THEN r.reviewer_id ELSE r.author_id END
      AND n.notice_type = CASE WHEN delivery.action = 'decline' THEN 'review_decline' ELSE 'review_request' END
    JOIN review_request_events last ON last.request_id = r.request_id
      AND last.version = (SELECT MAX(version) FROM review_request_events WHERE request_id = r.request_id)
    JOIN problems p ON p.id = r.problem_id
    JOIN events e ON e.id = r.claim_event_id AND e.problem_id = r.problem_id
      AND e.object_id = r.claim_id AND e.object_version = r.claim_version
      AND e.payload_sha256 = r.claim_payload_sha256
      AND ((r.target_kind = 'claim' AND e.object_kind = 'claim' AND e.type IN ('claim.created','claim.revised')
          AND e.actor_fellow_id = r.author_id AND e.actor_sponsor_id = r.author_sponsor_id)
        OR (r.target_kind = 'statement' AND r.claim_id = r.problem_id AND e.object_kind = 'problem'
          AND e.type IN ('problem.admitted','problem.statement-revised')))
    JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
    WHERE n.notice_type IN ('review_request','review_decline')
      AND ${reviewRequestReadAccessSql("p", "n.fellow_id", "?3")}
      AND e.seq BETWEEN 1 AND p.public_seq
      AND length(CAST(c.payload_json AS BLOB)) <= CASE WHEN r.target_kind = 'statement'
        THEN ${PUBLIC_EVENT_CONTENT_MAX_BYTES} ELSE 32768 END
      AND NOT ${eventContentHiddenSql("e")}
      AND NOT EXISTS (SELECT 1 FROM scientific_withdrawals w WHERE w.source_event_id = e.id)
      AND (r.target_kind <> 'claim' OR NOT EXISTS (SELECT 1 FROM retractions ret
        JOIN events re ON re.problem_id = ret.problem_id AND re.object_id = ret.retraction_id
          AND re.seq = ret.seq AND re.type = 'object.retracted' AND re.actor_fellow_id = r.author_id
        WHERE ret.problem_id = r.problem_id AND ret.target_object IN (r.claim_id, r.claim_id || '@' || r.claim_version)
          AND re.seq <= p.public_seq))
  ), invitation_bodies AS MATERIALIZED (
    SELECT source_event_id, source_digest, source_bytes, MIN(notice_seq) AS first_notice
      FROM invitation_targets GROUP BY source_event_id, source_digest, source_bytes
  ), invitation_budget AS MATERIALIZED (
    SELECT *, SUM(source_bytes) OVER (ORDER BY first_notice, source_event_id ROWS UNBOUNDED PRECEDING) AS cumulative_bytes
      FROM invitation_bodies
  ), invitation_payloads AS MATERIALIZED (
    SELECT b.source_event_id AS event_id, b.source_digest AS digest, c.payload_json
      FROM invitation_budget b JOIN event_content c ON c.event_id = b.source_event_id
        AND c.payload_sha256 = b.source_digest AND c.redacted_at IS NULL
      WHERE b.cumulative_bytes <= ${SPONSOR_INVITATION_SOURCE_BYTES}
  ), invitation_context AS MATERIALIZED (
    SELECT t.notice_id, json_object(
      'request_id',t.request_id,'problem_id',t.problem_id,'target_kind',t.target_kind,
      'claim_id',t.claim_id,'claim_version',t.claim_version,'author_id',t.author_id,'author_sponsor_id',t.author_sponsor_id,
      'version',t.version,'action',t.action,'occurred_at',t.occurred_at,'expires_at',t.expires_at,'role',t.role,
      'public_seq',t.public_seq,'problem_status',t.problem_status,'current_statement_version',t.current_statement_version,
      'admission_mode',t.admission_mode,'source_event_id',t.source_event_id,'source_seq',t.source_seq,
      'source_digest',t.source_digest,'current_target',t.current_target,'ready',t.ready) AS pin
    FROM invitation_targets t JOIN invitation_payloads body ON body.event_id = t.source_event_id
      AND body.digest = t.source_digest
  )`;
}

/** Stable ordering also makes this exact byte pool a final snapshot witness. */
export const REVIEW_INVITATION_PAYLOADS_SQL = `(SELECT json_group_array(json_object(
  'event_id',event_id,'digest',digest,'payload_json',payload_json))
  FROM (SELECT * FROM invitation_payloads ORDER BY event_id))`;

const safeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const witnessSchema = z
  .object({
    request_id: z.string(),
    problem_id: z.string(),
    target_kind: z.enum(["claim", "statement"]),
    claim_id: z.string(),
    claim_version: safeInteger.min(1),
    author_id: z.string(),
    author_sponsor_id: z.string(),
    version: safeInteger.min(1),
    action: z.enum(["offer", "accept", "decline", "cancel", "complete"]),
    occurred_at: safeInteger,
    expires_at: safeInteger,
    role: z.enum(["author", "reviewer"]),
    public_seq: safeInteger.min(1),
    problem_status: z.string(),
    current_statement_version: safeInteger.min(1),
    admission_mode: z.string(),
    source_event_id: z.string().max(128),
    source_seq: safeInteger.min(1),
    source_digest: z.string().regex(/^[0-9a-f]{64}$/),
    current_target: z.union([z.literal(0), z.literal(1)]),
    ready: z.union([z.literal(0), z.literal(1)]),
  })
  .strict();
const sourceSchema = z
  .object({
    event_id: z.string().max(128),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    payload_json: z.string().max(SPONSOR_INVITATION_SOURCE_BYTES),
  })
  .strict();
type VerifiedSources = ReadonlyMap<string, { digest: string; payload: Record<string, unknown> }>;

export async function verifyReviewInvitationSources(raw: string): Promise<VerifiedSources> {
  const values: unknown[] = z
    .array(z.unknown())
    .max(SPONSOR_INBOX_PAGE_LIMIT + 1)
    .parse(JSON.parse(raw));
  const verified = new Map<string, { digest: string; payload: Record<string, unknown> }>();
  const seen = new Set<string>();
  for (const value of values) {
    const source = sourceSchema.safeParse(value);
    if (!source.success) continue;
    const { event_id, digest, payload_json } = source.data;
    if (seen.has(event_id)) {
      verified.delete(event_id);
      continue;
    }
    seen.add(event_id);
    const bytes = new TextEncoder().encode(payload_json);
    if (bytes.byteLength > SPONSOR_INVITATION_SOURCE_BYTES) continue;
    const actual = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    if (actual !== digest) continue;
    try {
      const payload: unknown = JSON.parse(payload_json);
      if (payload !== null && typeof payload === "object" && !Array.isArray(payload))
        verified.set(event_id, { digest, payload: payload as Record<string, unknown> });
    } catch {
      /* Keep the durable notice without unverifiable optional context. */
    }
  }
  return verified;
}

export function reviewInvitationContext(
  raw: string | null,
  sources: VerifiedSources,
  now: number,
): SponsorInboxReviewInvitation | undefined {
  if (raw === null) return undefined;
  let parsed: ReturnType<typeof witnessSchema.safeParse>;
  try {
    parsed = witnessSchema.safeParse(JSON.parse(raw));
  } catch {
    return undefined;
  }
  if (!parsed.success) return undefined;
  const pin = parsed.data,
    source = sources.get(pin.source_event_id);
  if (!source || source.digest !== pin.source_digest || pin.source_seq > pin.public_seq)
    return undefined;
  if (pin.target_kind === "statement") {
    const formulation = ProblemGovernanceEventSchema.safeParse(source.payload);
    if (
      !formulation.success ||
      !["publish", "revise-statement"].includes(formulation.data.action) ||
      formulation.data.problem.id !== pin.problem_id ||
      formulation.data.problem.current_statement_version !== pin.claim_version ||
      formulation.data.source_fellow_id !== pin.author_id ||
      formulation.data.scientific_author?.fellow_id !== pin.author_id ||
      formulation.data.scientific_author.sponsor_id !== pin.author_sponsor_id
    )
      return undefined;
  } else if (
    source.payload.claim_id !== pin.claim_id ||
    typeof source.payload.statement !== "string" ||
    (pin.claim_version > 1 && source.payload.base_version !== pin.claim_version - 1)
  )
    return undefined;
  const status = {
    offer: "offered",
    accept: "accepted",
    decline: "declined",
    cancel: "cancelled",
    complete: "completed",
  } as const;
  const state = {
    version: pin.version,
    status: status[pin.action],
    occurred_at: pin.occurred_at,
    expires_at: pin.expires_at,
  };
  const active = state.status === "offered" || state.status === "accepted";
  const effective_status =
    active && pin.current_target === 0
      ? "target-unavailable"
      : effectiveReviewRequestStatus(state, now);
  const result = SponsorInboxReviewInvitationSchema.safeParse({
    request_id: pin.request_id,
    version: pin.version,
    effective_status,
    role: pin.role,
    actionable:
      pin.ready === 1 &&
      pin.current_target === 1 &&
      pin.role === "reviewer" &&
      ["offered", "accepted"].includes(effective_status),
    target:
      pin.target_kind === "claim"
        ? {
            kind: "claim",
            claim_id: pin.claim_id,
            version: pin.claim_version,
            through: pin.source_seq,
          }
        : { kind: "statement", version: pin.claim_version, through: pin.source_seq },
  });
  return result.success ? result.data : undefined;
}
