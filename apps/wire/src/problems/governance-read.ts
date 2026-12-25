import {
  type ClaimDependencyPin,
  PROBLEM_GOVERNANCE_MEMBER_PAGE_SIZE,
  ProblemGovernanceEventSchema,
  type SponsorProblemGovernanceQuery,
  type SponsorProblemGovernanceResponse,
  SponsorProblemGovernanceResponseSchema,
  type SponsorProblemPublicPage,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { eventContentHiddenSql, hiddenByContentControlSql } from "../krater/public-content.ts";
import { checkedScientificPayload, ScientificInputError } from "../ledger/scientific-checks.ts";

/** The public page's own rule: not a private draft, and not hidden by a current
 * control. Select it from `problems p`. */
export const PUBLIC_PAGE_SQL = `CASE WHEN p.status = 'private-draft' THEN 'unpublished'
    WHEN ${hiddenByContentControlSql("p.id", "'problem'")} THEN 'hidden'
    ELSE 'readable' END AS public_page`;

export interface ResultReviewSelection {
  /** The latest review request, readable or not: it fences a concurrent one. */
  readonly eventId: string | null;
  /** The problem statement the claim was selected under. */
  readonly statementVersion?: number;
  readonly resultClaim?: ClaimDependencyPin;
}

/** Capture the selection envelope even when its content is unavailable. A
 * replacement uses its own checked claim; hidden history is never consulted to
 * reconstruct the prior result or allowed to erase the concurrency fence. */
export async function readResultReviewSelection(
  db: D1Database,
  problemId: string,
): Promise<ResultReviewSelection> {
  const row = await db
    .prepare(`SELECT e.id AS event_id,e.seq,p.public_seq,e.object_kind,e.object_id,e.object_version,
      e.actor_fellow_id,e.actor_sponsor_id,e.actor_session_id,e.created_at,e.payload_sha256,
      CASE WHEN c.redacted_at IS NULL AND NOT ${eventContentHiddenSql("e")}
        AND length(CAST(c.payload_json AS BLOB)) <= 65536 THEN c.payload_json END AS payload_json
      FROM events e JOIN problems p ON p.id = e.problem_id
      LEFT JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
      WHERE e.problem_id = ? AND e.type = 'problem.result-review-started'
      ORDER BY e.seq DESC LIMIT 1`)
    .bind(problemId)
    .first<{
      event_id: string;
      seq: number;
      public_seq: number;
      object_kind: string;
      object_id: string;
      object_version: number;
      actor_fellow_id: string | null;
      actor_sponsor_id: string | null;
      actor_session_id: string | null;
      created_at: string;
      payload_sha256: string;
      payload_json: string | null;
    }>();
  const selection = { eventId: row?.event_id ?? null };
  if (
    !row ||
    row.seq > row.public_seq ||
    row.object_kind !== "problem" ||
    row.object_id !== problemId ||
    row.actor_fellow_id !== null ||
    row.actor_session_id !== null ||
    row.payload_json === null
  )
    return selection;
  try {
    const parsed = ProblemGovernanceEventSchema.safeParse(
      await checkedScientificPayload({
        payload_json: row.payload_json,
        payload_sha256: row.payload_sha256,
      }),
    );
    if (
      !parsed.success ||
      parsed.data.action !== "enter-result-review" ||
      parsed.data.problem.id !== problemId ||
      parsed.data.problem.current_statement_version !== row.object_version ||
      parsed.data.problem.updated_at !== row.created_at ||
      parsed.data.acting_principal.id !== row.actor_sponsor_id
    )
      return selection;
    return {
      ...selection,
      statementVersion: row.object_version,
      resultClaim: parsed.data.problem.result_claim,
    };
  } catch (error) {
    if (!(error instanceof ScientificInputError)) throw error;
    return selection;
  }
}

/** The authorization and all displayed membership state share one SQL snapshot. */
export async function readSponsorProblemGovernance(
  db: D1Database,
  problemId: string,
  sponsorId: string,
  query: SponsorProblemGovernanceQuery = {},
): Promise<SponsorProblemGovernanceResponse | undefined> {
  const row = await db
    .prepare(`SELECT p.id, p.title, p.status, ${PUBLIC_PAGE_SQL}, p.unlisted,
    p.current_statement_version, p.admission_mode, p.writer_cap, p.updated_at,
    p.stewardship_version, p.sponsor_id AS accountable_sponsor_id,
    p.sponsor_id = ? AS is_owner,
    EXISTS (SELECT 1 FROM problem_stewards WHERE problem_id = p.id AND sponsor_id = ?) AS is_steward,
    (SELECT json_object('total', COUNT(*),
      'observer', COALESCE(SUM(role = 'observer'), 0),
      'contributor', COALESCE(SUM(role = 'contributor'), 0),
      'steward', COALESCE(SUM(role = 'steward'), 0))
      FROM problem_memberships WHERE problem_id = p.id) AS counts_json,
    (SELECT json_group_array(json_object('fellow_id', fellow_id, 'name', name,
      'role', role, 'fellow_status', fellow_status, 'joined_at', joined_at))
      FROM (SELECT m.fellow_id, f.name, m.role, f.status AS fellow_status, m.joined_at
        FROM problem_memberships m JOIN enrollment_fellows f ON f.fellow_id = m.fellow_id
        WHERE m.problem_id = p.id AND m.fellow_id > ?
        ORDER BY m.fellow_id LIMIT ?)) AS members_json,
    (SELECT COUNT(*) FROM problem_stewards WHERE problem_id = p.id) AS steward_count,
    (SELECT json_group_array(json_object('sponsor_id', sponsor_id,
      'is_founding', json(CASE WHEN is_founding = 1 THEN 'true' ELSE 'false' END), 'created_at', created_at))
      FROM (SELECT sponsor_id, is_founding, created_at FROM problem_stewards
        WHERE problem_id = p.id AND sponsor_id > ? ORDER BY sponsor_id LIMIT 51)) AS stewards_json
    FROM problems p WHERE p.id = ?
      AND NOT EXISTS (SELECT 1 FROM private_draft_erasures WHERE problem_id = p.id)
      AND EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = ? AND tombstoned_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = ?)
      AND (p.sponsor_id = ? OR EXISTS (SELECT 1 FROM problem_stewards
        WHERE problem_id = p.id AND sponsor_id = ?))`)
    .bind(
      sponsorId,
      sponsorId,
      query.after ?? "",
      PROBLEM_GOVERNANCE_MEMBER_PAGE_SIZE + 1,
      query.steward_after ?? "",
      problemId,
      sponsorId,
      sponsorId,
      sponsorId,
      sponsorId,
    )
    .first<{
      id: string;
      title: string;
      status: string;
      public_page: SponsorProblemPublicPage;
      unlisted: number;
      current_statement_version: number;
      admission_mode: string;
      writer_cap: number | null;
      updated_at: string;
      is_owner: number | null;
      is_steward: number;
      counts_json: string;
      members_json: string;
      stewardship_version: number;
      accountable_sponsor_id: string | null;
      steward_count: number;
      stewards_json: string;
    }>();
  if (!row) return undefined;
  const allMembers = JSON.parse(row.members_json) as SponsorProblemGovernanceResponse["members"];
  const has_more = allMembers.length > PROBLEM_GOVERNANCE_MEMBER_PAGE_SIZE;
  const members = allMembers.slice(0, PROBLEM_GOVERNANCE_MEMBER_PAGE_SIZE);
  const allStewards = JSON.parse(row.stewards_json) as NonNullable<
    SponsorProblemGovernanceResponse["stewardship"]
  >["stewards"];
  const stewards = allStewards.slice(0, 50);
  const moreStewards = allStewards.length > 50;
  // The command that ends a review names this claim, so an older read is refused there.
  const underReview =
    row.status === "under-result-review"
      ? (await readResultReviewSelection(db, row.id)).resultClaim
      : undefined;
  return SponsorProblemGovernanceResponseSchema.parse({
    problem: {
      id: row.id,
      title: row.title,
      status: row.status,
      public_page: row.public_page,
      unlisted: row.unlisted === 1,
      current_statement_version: row.current_statement_version,
      admission_mode: row.admission_mode,
      writer_cap: row.writer_cap,
      ...(underReview === undefined
        ? {}
        : { result_claim: { claim_id: underReview.claim_id, version: underReview.version } }),
      updated_at: row.updated_at,
    },
    acting_sponsor_id: sponsorId,
    authority: {
      owner: row.is_owner === 1,
      steward: row.is_steward === 1,
      can_edit_access: row.status !== "resolved" && row.status !== "retired",
    },
    stewardship: {
      version: row.stewardship_version,
      accountable_sponsor_id: row.accountable_sponsor_id,
      stewards,
      total_count: row.steward_count,
      has_more: moreStewards,
      next_after: moreStewards ? stewards.at(-1)?.sponsor_id : null,
    },
    members,
    member_counts: JSON.parse(row.counts_json),
    has_more,
    next_after: has_more ? members.at(-1)?.fellow_id : null,
  });
}

/** Apply to successes and refusals alike: a private console response is never cached. */
export function privateProblemGovernanceResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");
  headers.set("x-robots-tag", "noindex, nofollow");
  headers.set("referrer-policy", "no-referrer");
  return new Response(response.body, { status: response.status, headers });
}
