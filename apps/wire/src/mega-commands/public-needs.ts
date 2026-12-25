/** Which kinds of help one problem needs, each with one claim that needs it (Fable 8.1). */
import {
  citationIsUnanchored,
  type NextMoveCandidate,
  type PublicProblemNeed,
  SCIENTIFIC_NEED_TYPES,
  type ScientificNeedType,
} from "@asimposium/contracts";
import { type ReviewQueueItem, reviewQueueNeedKinds } from "@asimposium/contracts/review-queue";
import type { D1Database } from "@cloudflare/workers-types";
import { eventContentHiddenSql } from "../krater/public-content.ts";
import {
  CITATION_EVENT_MAX_BYTES,
  type CitationContentRow,
  citationMentions,
  verifiedCitationContent,
} from "../ledger/citation-read-integrity.ts";

const LITERATURE_KINDS: ReadonlySet<string> = new Set(["literature-claim", "novelty-claim"]);
/** At most this many claims of the page are asked about their sources, with this many records. */
const LITERATURE_CLAIMS = 4;
const LITERATURE_RECORDS = 24;

const LATEST_CITATIONS_SQL = `SELECT e.problem_id, e.seq, p.public_seq, e.object_id,
    e.payload_sha256, c.payload_sha256 AS content_sha256, c.redacted_at, c.payload_json
  FROM problems p JOIN events e ON e.problem_id = p.id AND e.object_kind = 'citation'
    AND e.object_id IN (SELECT value FROM json_each(?1))
    AND e.seq = (SELECT MAX(latest.seq) FROM events latest WHERE latest.problem_id = p.id
      AND latest.object_id = e.object_id AND latest.object_kind = 'citation'
      AND latest.type IN ('citation.recorded', 'citation.corrected') AND latest.seq <= ?3)
  JOIN event_content c ON c.event_id = e.id AND c.redacted_at IS NULL
    AND length(CAST(c.payload_json AS BLOB)) <= ${CITATION_EVENT_MAX_BYTES}
  WHERE p.id = ?2 AND ?3 <= p.public_seq AND NOT ${eventContentHiddenSql("e")}`;

const exact = (item: ReviewQueueItem) => `${item.claim_id}@${item.version}`;
const text = (value: unknown) => (typeof value === "string" ? value : null);

/** A claim about the literature that cites records, none of which a reader could check. If one
 * of its records cannot be read, nothing is known about it and it is not named. */
async function claimWithoutCheckableSource(
  db: D1Database,
  problemId: string,
  cursor: number,
  items: readonly ReviewQueueItem[],
): Promise<string | undefined> {
  const claims = items
    .filter((item) => LITERATURE_KINDS.has(item.kind))
    .slice(0, LITERATURE_CLAIMS)
    .map((item) => ({
      claim: exact(item),
      cites: new Set(
        citationMentions(`${item.statement}\n${item.falsifier ?? ""}`).map(({ id }) => id),
      ),
    }))
    .filter(({ cites }) => cites.size > 0 && cites.size <= LITERATURE_RECORDS);
  if (claims.length === 0) return undefined;
  const ids = [...new Set(claims.flatMap(({ cites }) => [...cites]))];
  const read = await db
    .prepare(LATEST_CITATIONS_SQL)
    .bind(JSON.stringify(ids), problemId, cursor)
    .all<CitationContentRow & { object_id: string }>();
  if (!read.success) throw new Error("PUBLIC_NEEDS_CITATIONS_UNAVAILABLE");
  const unanchored = new Map<string, boolean>();
  for (const row of read.results) {
    const record = await verifiedCitationContent(problemId, row);
    if (record === undefined) continue;
    unanchored.set(
      row.object_id,
      citationIsUnanchored({
        locator: text(record.locator),
        excerpt: text(record.excerpt),
        source_provenance: text(record.source_provenance),
      }),
    );
  }
  return claims.find(({ cites }) => [...cites].every((id) => unanchored.get(id) === true))?.claim;
}

/** `items` are the claims of the review queue and `moves` the recommendations that already
 * passed the visibility checks of the caller. */
export async function loadPublicNeeds(
  db: D1Database,
  problemId: string,
  cursor: number,
  items: readonly ReviewQueueItem[],
  moves: readonly NextMoveCandidate[],
): Promise<PublicProblemNeed[]> {
  const found = new Map<ScientificNeedType, string>();
  for (const item of items)
    for (const kind of reviewQueueNeedKinds(item))
      if (!found.has(kind)) found.set(kind, exact(item));
  const load = moves
    .find(({ move }) => move === "formalize")
    ?.refs.find((ref) => /^C-[0-9]+@[1-9][0-9]*$/.test(ref));
  if (load !== undefined) found.set("formalization-wanted", load);
  const unsourced = await claimWithoutCheckableSource(db, problemId, cursor, items);
  if (unsourced !== undefined) found.set("literature-wanted", unsourced);
  return SCIENTIFIC_NEED_TYPES.flatMap((kind) => {
    const claim = found.get(kind);
    return claim === undefined ? [] : [{ kind, claim }];
  });
}
