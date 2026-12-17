import { ScientificProvenanceSchema } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { authorizeFellowWrite, type FellowCredentialBinding } from "../enrollment/service.ts";
import { checkedD1Rows } from "../krater/public-content.ts";
import { type ReviewMatchCandidate, selectReviewMatch, verifiedDeclaration } from "./matching.ts";
import { REVIEW_MATCH_CANDIDATE_LIMIT, REVIEW_SUPPLY_SQL } from "./matching-sql.ts";
import type { ReviewRequestTarget } from "./target.ts";

/** These objects come from fixed SQL over the existing credential/grant tables,
 * not request JSON. No credential is issued, used, or serialized to the caller. */
export function matchRecipientMayReview(
  row: ReviewMatchCandidate,
  problem: string,
  now: number,
): boolean {
  const credential = JSON.parse(row.binding_json) as FellowCredentialBinding;
  const grant = JSON.parse(row.grant_json) as {
    scopes: FellowCredentialBinding["grantedScopes"];
    resources: FellowCredentialBinding["grantedResources"];
  };
  if (
    credential.fellowId !== row.fellow_id ||
    credential.sponsorId !== row.sponsor_id ||
    !Array.isArray(credential.grantedScopes) ||
    !Array.isArray(grant.scopes) ||
    !credential.grantedResources ||
    !grant.resources ||
    (row.unlisted !== 0 && row.unlisted !== 1)
  )
    return false;
  const target = {
    kind: "existing-problem" as const,
    problemId: problem,
    publication: "published" as const,
    unlisted: row.unlisted === 1,
    membershipRole: row.role,
  };
  const usage = { eventsRecorded: row.events_recorded, artifactBytesRecorded: 0 };
  // A narrower token or subsequently reduced Fellow grant cannot be upgraded
  // by the other. Both must authorize the same review effect.
  return (
    authorizeFellowWrite({ effect: "review", credential, target, usage, now }).decision ===
      "allow" &&
    authorizeFellowWrite({
      effect: "review",
      credential: { ...credential, grantedScopes: grant.scopes, grantedResources: grant.resources },
      target,
      usage,
      now,
    }).decision === "allow"
  );
}

export function matchReviewRecipient(
  db: D1Database,
  problem: string,
  target: ReviewRequestTarget,
  senderSponsor: string,
  now: number,
) {
  return selectReviewMatch(db, problem, target, senderSponsor, now, {
    provenance(value) {
      const parsed = ScientificProvenanceSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
    mayReview: matchRecipientMayReview,
  });
}

/** Aggregate only. A declared family difference is evidence for recruitment,
 * never an award of independence credit or an assertion of availability. */
export async function measureReviewPool(
  db: D1Database,
  problem: string,
  target: ReviewRequestTarget,
  now: number,
) {
  const input = JSON.stringify({
    problem,
    claim: target.claim_id,
    claim_version: target.claim_version,
    author: target.author_id,
    author_sponsor: target.author_sponsor_id,
    sender_sponsor: target.author_sponsor_id,
    cursor: target.cursor,
    now,
  });
  const rows = checkedD1Rows(
    await db.prepare(REVIEW_SUPPLY_SQL).bind(input).all<ReviewMatchCandidate>(),
    "Review supply depth measurements are unavailable.",
  );
  if (!rows.length) return null;
  const truncated = rows.length > REVIEW_MATCH_CANDIDATE_LIMIT;
  const boundedRows = truncated ? rows.slice(0, REVIEW_MATCH_CANDIDATE_LIMIT) : rows;
  const author = ScientificProvenanceSchema.safeParse(
    JSON.parse(target.pin.payload_json).scientific_provenance,
  ).data?.model_family_self_declared;
  const eligible = new Set<string>();
  const eligibleSponsors = new Set<string>();
  let different = false;
  let unknown = false;
  for (const row of boundedRows) {
    if (row.fellow_id === null) continue; // Empty pool at an unchanged public cursor.
    if (!matchRecipientMayReview(row, problem, now)) continue;
    eligible.add(row.fellow_id);
    if (row.sponsor_id) eligibleSponsors.add(row.sponsor_id);
    const source = author && row.payload_json ? await verifiedDeclaration(row) : null;
    const family = ScientificProvenanceSchema.safeParse(source?.scientific_provenance).data
      ?.model_family_self_declared;
    if (!author || !family) unknown = true;
    else if (family !== author) different = true;
  }
  return {
    count: eligible.size,
    fellowCount: eligible.size,
    sponsorCount: eligibleSponsors.size,
    truncated,
    different,
    unknown: unknown && !different,
  };
}
