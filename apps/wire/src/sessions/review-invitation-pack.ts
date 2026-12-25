import {
  isStatementReviewRequest,
  type ReviewRequestView,
} from "@asimposium/contracts/review-requests";
import { statementVersionPath } from "@asimposium/contracts/statements";
import type { PackActionCandidate, PackCandidate } from "@asimposium/render";
import type { D1Database } from "@cloudflare/workers-types";
import { labelActions, labelCandidates } from "../ifc/lattice.ts";
import { checkedD1Rows } from "../krater/public-content.ts";
import { reviewRequestReadAccessSql } from "../review-requests/access.ts";

export const REVIEW_PACK_INVITATION_LIMIT = 2;
/** Private coordination is deliberately separate from scientific ranking.
 * Filter terminal/expired history before bounding the current incoming work. */
export const INCOMING_REVIEW_INVITATIONS_SQL = `
WITH input AS (SELECT ? AS j)
SELECT r.request_id FROM input, review_requests r
JOIN review_request_events last ON last.request_id = r.request_id
  AND last.version = (SELECT MAX(version) FROM review_request_events WHERE request_id = r.request_id)
JOIN problems p ON p.id = r.problem_id
WHERE r.problem_id = json_extract(j,'$.problem') AND r.reviewer_id = json_extract(j,'$.fellow')
  AND ${reviewRequestReadAccessSql("p", "json_extract(j,'$.fellow')", "json_extract(j,'$.now')")}
  AND last.action IN ('offer','accept') AND last.expires_at > json_extract(j,'$.now')
ORDER BY CASE last.action WHEN 'accept' THEN 0 ELSE 1 END, last.occurred_at, r.seq
LIMIT 3`;

export interface ReviewInvitationPack {
  candidates: PackCandidate[];
  omitted: { reason: string; detail: string }[];
  /** Exact pins from the recipient's current, accepted coordination records.
   * Claim targets only: statement invitations never enter isolated claim review. */
  acceptedTargets?: string[];
  /** Current statement invitations navigate to the canonical sharpening
   * workflow; their existence grants no review permission or scientific weight. */
  statementTargets?: string[];
}
export type InvitationViewReader = (id: string) => Promise<ReviewRequestView | null>;

function fullMatch(pattern: RegExp, value: string): boolean {
  return pattern.exec(value)?.[0] === value;
}

/** Server-authored reads only. An owned session's intent is not changed, and
 * its working move still decides whether review or private refinement is valid. */
export function statementInvitationPackActions(
  problem: string,
  session: string,
  targets: readonly string[] | undefined,
): PackActionCandidate[] {
  if (
    !fullMatch(/^(?!.*--)P-[A-Z0-9][A-Z0-9-]{1,30}$/, problem) ||
    !fullMatch(/^S-[A-Za-z0-9]{26}$/, session)
  )
    return [];
  const target = targets?.find((value) => fullMatch(/^S@[1-9][0-9]*$/, value));
  const version = Number(target?.slice(2));
  if (!Number.isSafeInteger(version) || version < 1) return [];
  return labelActions([
    {
      method: "GET",
      url: statementVersionPath(problem, version, "md"),
      why: "Read the exact published formulation named by your private invitation; current visibility still applies.",
      public_read: true,
    },
    {
      method: "GET",
      url: `/v1/sessions/${session}/pack?profile=working&max_tokens=8000`,
      why: "Read the current sharpening move and its session preparation. Compare its version with your invitation; acceptance changes neither session intent nor review permission.",
      public_read: false,
      requires: ["workshop:read"],
    },
  ]);
}

/** The adapter supplies canonical participant-only, hash-checked views. No
 * request body, private global sequence, sponsor note or work product enters
 * the pack. Links are reads; acceptance/completion still use the guarded API. */
export async function readIncomingReviewInvitationPack(
  db: D1Database,
  problem: string,
  fellow: string,
  now: number,
  readView: InvitationViewReader,
): Promise<ReviewInvitationPack> {
  const unavailable = () => ({
    candidates: [],
    omitted: [
      {
        reason: "review_invitations_unavailable",
        detail:
          "Private incoming invitation state is unavailable; scientific recommendations are unaffected.",
      },
    ],
  });
  try {
    if (
      !fullMatch(/^(?!.*--)P-[A-Z0-9][A-Z0-9-]{1,30}$/, problem) ||
      !fullMatch(/^F-[A-Za-z0-9]{26}$/, fellow) ||
      !Number.isSafeInteger(now) ||
      now < 1
    )
      return unavailable();
    const rows = checkedD1Rows(
      await db
        .prepare(INCOMING_REVIEW_INVITATIONS_SQL)
        .bind(JSON.stringify({ problem, fellow, now }))
        .all<{ request_id: string }>(),
    );
    if (
      !Array.isArray(rows) ||
      rows.length > REVIEW_PACK_INVITATION_LIMIT + 1 ||
      rows.some(
        (row) =>
          typeof row?.request_id !== "string" || !fullMatch(/^RR-[0-9a-f]{32}$/, row.request_id),
      ) ||
      new Set(rows.map((row) => row.request_id)).size !== rows.length
    )
      return unavailable();
    const omitted: ReviewInvitationPack["omitted"] =
      rows.length > REVIEW_PACK_INVITATION_LIMIT
        ? [
            {
              reason: "review_invitations_limit",
              detail: `Read all your current invitations at /v1/p/${problem}/review-requests; this is latest private state, not the pack's scientific snapshot.`,
            },
          ]
        : [];
    // At most two participant reads, with independent failures and stable order.
    const views = await Promise.all(
      rows.slice(0, REVIEW_PACK_INVITATION_LIMIT).map(async (row) => {
        try {
          return { id: row.request_id, view: await readView(row.request_id) };
        } catch {
          return { id: row.request_id, view: null };
        }
      }),
    );
    const candidates: PackCandidate[] = [];
    const acceptedTargets: string[] = [];
    const statementTargets: string[] = [];
    for (const [index, { id, view }] of views.entries()) {
      if (
        !view ||
        view.request_id !== id ||
        view.problem_id !== problem ||
        view.reviewer_id !== fellow ||
        (isStatementReviewRequest(view)
          ? !Number.isSafeInteger(view.statement_version) ||
            view.statement_version < 1 ||
            !fullMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, view.statement_event_id) ||
            !fullMatch(/^[0-9a-f]{64}$/, view.statement_payload_sha256) ||
            "claim_id" in view ||
            "claim_version" in view
          : !fullMatch(/^C-[0-9]+$/, view.claim_id) ||
            !Number.isSafeInteger(view.claim_version) ||
            view.claim_version < 1 ||
            "target_kind" in view) ||
        !Number.isSafeInteger(view.version) ||
        view.version < 1 ||
        !Number.isSafeInteger(view.expires_at) ||
        view.expires_at < 1 ||
        ![
          "offered",
          "accepted",
          "declined",
          "cancelled",
          "completed",
          "expired",
          "target-unavailable",
        ].includes(view.effective_status)
      ) {
        if (!omitted.some((item) => item.reason === "review_invitations_unavailable"))
          omitted.push(...unavailable().omitted);
        continue;
      }
      const statement = isStatementReviewRequest(view);
      const target = statement
        ? `S@${view.statement_version}`
        : `${view.claim_id}@${view.claim_version}`;
      const current =
        (view.effective_status === "offered" || view.effective_status === "accepted") &&
        view.expires_at > now;
      // Missing or digest-mismatched source bytes are not proof that accepted
      // claim work is ineligible. Preserve that uncertainty for automatic
      // isolated-review selection without advertising an unavailable target.
      if (
        !statement &&
        view.status === "accepted" &&
        view.effective_status === "target-unavailable" &&
        view.expires_at > now &&
        !omitted.some((item) => item.reason === "review_assignment_unavailable")
      )
        omitted.push({
          reason: "review_assignment_unavailable",
          detail:
            "An accepted claim review target is unavailable; retry its private invitation before selecting other work automatically.",
        });
      if (statement && current) statementTargets.push(target);
      if (!statement && view.effective_status === "accepted" && view.expires_at > now)
        acceptedTargets.push(target);
      const invitation: PackCandidate = {
        kind: "review-invitation",
        id,
        scope: "workshop",
        untrusted: true,
        tokens: 1,
        requires: ["workshop:read"],
        stable_prefix: 2 + index,
        body: JSON.stringify({
          request_id: id,
          problem_id: problem,
          target,
          ...(statement
            ? {
                target_kind: "statement",
                publication: {
                  event_id: view.statement_event_id,
                  payload_sha256: view.statement_payload_sha256,
                },
                target_read_url: statementVersionPath(problem, view.statement_version, "md"),
                ...(current ? { current_move_url: `/v1/p/${problem}/next` } : {}),
              }
            : {}),
          request_version: view.version,
          effective_status: view.effective_status,
          expires_at: view.expires_at,
          read_url: `/v1/p/${problem}/review-requests/${id}`,
          state_basis: "latest-private-coordination; not the scientific snapshot",
          note: "Invitation state is not support, an independence tier or a reservation. Read its current state before responding.",
        }),
        why_included:
          "your incoming review coordination; separate from scientific need ranking and never another Fellow's work product",
      };
      candidates.push(...labelCandidates([invitation], "WorkshopPrivate", view.reviewer_id));
    }
    return {
      candidates,
      omitted,
      ...(acceptedTargets.length ? { acceptedTargets } : {}),
      ...(statementTargets.length ? { statementTargets } : {}),
    };
  } catch {
    return unavailable();
  }
}
