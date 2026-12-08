import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { checkedD1Rows } from "../krater/public-content.ts";
import { normHash } from "../split/policy.ts";
import { checkedScientificPayload } from "./scientific-checks.ts";

interface Withdrawal {
  claim_id: string;
  head_seq: number;
  head_event_id: string;
  head_digest: string;
  head_body: string;
  author_event_id: string;
  author_digest: string;
  author_body: string;
  withdrawal_event_id: string;
  withdrawal_digest: string;
  withdrawal_body: string;
}

export class ClaimNormUnavailableError extends Error {}

/** P11's exemption is a verified author withdrawal, never a disposition flag.
 * Keep the same structural source selector as the atomic database guard. */
export async function readClaimNormReservation(
  db: D1Database,
  problemId: string,
  hash: string,
  excludeId = "",
): Promise<{ duplicateId: string | null; withdrawals: Withdrawal[] }> {
  const matches = checkedD1Rows(
    await db
      .prepare(`WITH matches AS MATERIALIZED (
      SELECT id FROM claims WHERE problem_id = ? AND norm_hash = ? AND id <> ?
      ORDER BY id LIMIT 65
    ) SELECT m.id AS matched_id, w.* FROM matches m
    LEFT JOIN claim_norm_withdrawals w ON w.problem_id = ? AND w.claim_id = m.id
      AND w.withdrawal_event_id = (SELECT first.withdrawal_event_id FROM claim_norm_withdrawals first
        WHERE first.problem_id = w.problem_id AND first.claim_id = w.claim_id
        ORDER BY first.withdrawal_seq LIMIT 1)`)
      .bind(problemId, hash, excludeId, problemId)
      .all<Withdrawal & { matched_id: string }>(),
  );
  if (matches.length > 64) throw new ClaimNormUnavailableError();
  const withdrawals: Withdrawal[] = [];
  let bytes = 0;
  for (const row of matches) {
    if (!row.withdrawal_event_id) return { duplicateId: row.matched_id, withdrawals: [] };
    try {
      let rowBytes = 0;
      for (const source of ["head", "author", "withdrawal"] as const) {
        const body = row[`${source}_body`];
        const size = new TextEncoder().encode(body).byteLength;
        bytes += size;
        rowBytes += size;
        if (rowBytes > 512 * 1024 || bytes > 4 * 1024 * 1024) throw new ClaimNormUnavailableError();
        const payload = await checkedScientificPayload({
          payload_json: body,
          payload_sha256: row[`${source}_digest`],
        });
        if (
          source === "head" &&
          (typeof payload.statement !== "string" || (await normHash(payload.statement)) !== hash)
        )
          throw new ClaimNormUnavailableError();
      }
    } catch {
      throw new ClaimNormUnavailableError();
    }
    withdrawals.push(row);
  }
  return { duplicateId: null, withdrawals };
}

/** The final set check also covers a new matching claim withdrawn between
 * admission and commit: unseen source bytes cannot acquire an exemption.
 * Eight witnesses per statement stay below D1's parameter and row limits. */
export function claimNormReservationGuards(
  db: D1Database,
  problemId: string,
  hash: string,
  ownClaimId: string,
  withdrawals: readonly Withdrawal[],
): D1PreparedStatement[] {
  const guards: D1PreparedStatement[] = [];
  for (let offset = 0; offset < withdrawals.length; offset += 8) {
    const chunk = withdrawals.slice(offset, offset + 8);
    guards.push(
      db
        .prepare(`WITH expected(claim_id,head_seq,head_event,author_event,withdrawal_event,
      head_body,author_body,withdrawal_body) AS (VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?)").join(",")})
      SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM expected x WHERE NOT EXISTS (
        SELECT 1 FROM claim_norm_withdrawals w WHERE w.problem_id = ? AND w.claim_id = x.claim_id
          AND w.head_seq = x.head_seq AND w.head_event_id = x.head_event
          AND w.author_event_id = x.author_event AND w.withdrawal_event_id = x.withdrawal_event
          AND w.head_body = x.head_body AND w.author_body = x.author_body
          AND w.withdrawal_body = x.withdrawal_body
      )) THEN 1 ELSE json_extract('[]', '$[CLAIM_NORM_REFERENCE_CHANGED') END`)
        .bind(
          ...chunk.flatMap((row) => [
            row.claim_id,
            row.head_seq,
            row.head_event_id,
            row.author_event_id,
            row.withdrawal_event_id,
            row.head_body,
            row.author_body,
            row.withdrawal_body,
          ]),
          problemId,
        ),
    );
  }
  guards.push(
    db
      .prepare(`SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM claims WHERE problem_id = ? AND norm_hash = ? AND id <> ?
      AND id NOT IN (SELECT value FROM json_each(?))
  ) THEN 1 ELSE json_extract('[]', '$[CLAIM_NORM_REFERENCE_CHANGED') END`)
      .bind(problemId, hash, ownClaimId, JSON.stringify(withdrawals.map((row) => row.claim_id))),
  );
  return guards;
}
