import { GapFileRequestSchema, GapTransitionRequestSchema } from "@asimposium/contracts";
import {
  type ProofGapRecord,
  type ProofGapsQuery,
  type ProofGapsResponse,
  ProofGapsResponseSchema,
} from "@asimposium/contracts/proof-gaps";
import type { D1Database } from "@cloudflare/workers-types";
import {
  composeProofGapSnapshot,
  type ProofGapDecoders,
  type ProofGapPage,
  ProofGapReadError,
  readProofGaps,
} from "./proof-gaps-read.ts";

const decoders: ProofGapDecoders = {
  filed(value) {
    const parsed = GapFileRequestSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  },
  settled(value) {
    // The immutable writer explicitly stores closed_by:null for withdrawal;
    // the original write request correctly forbids that optional field.
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (record.closed_by === null) {
        const { closed_by: _empty, ...request } = record;
        value = request;
      }
    }
    const parsed = GapTransitionRequestSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  },
};

export async function loadProofGaps(
  db: D1Database,
  problem: string,
  query: ProofGapsQuery = {},
  unownedAt?: string,
  selection?: "nominal-open",
) {
  const result = await readProofGaps(db, problem, query, decoders, unownedAt, selection);
  return { ...result, face: ProofGapsResponseSchema.parse(result.face) };
}

export type ProofGapContextReader = (
  db: D1Database,
  problem: string,
  query: { through: number; after: number },
  unownedAt?: string,
  selection?: "nominal-open",
) => Promise<ProofGapPage>;

export interface ProofGapContext {
  gaps: ProofGapRecord[];
  omitted: ProofGapsResponse["omitted"];
  history_next_after: number | null;
  nominal_open_next_after: number | null;
}

/** Two independently bounded selections share one scientific cursor: the first
 * eight historical admissions preserve unknown settlements, while eight
 * nominally open admissions prevent settled history from starving live work.
 * Only the canonical decoder establishes status. The second selection says
 * nothing about excluded settlements; history continuation always survives.
 * No lease filter applies: owned obligations still belong in research context. */
export async function loadProofGapContext(
  db: D1Database,
  problem: string,
  cursor: number,
  read: ProofGapContextReader = loadProofGaps,
): Promise<ProofGapContext> {
  if (
    /^(?!.*--)P-[A-Z0-9][A-Z0-9-]{1,30}$/.exec(problem)?.[0] !== problem ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0
  )
    throw new ProofGapReadError("query");
  const query = { through: cursor, after: 0 };
  const [history, nominalOpen] = await Promise.all([
    read(db, problem, query),
    read(db, problem, query, undefined, "nominal-open"),
  ]);
  if (
    history.unlisted !== nominalOpen.unlisted ||
    history.problemStatus !== nominalOpen.problemStatus
  )
    throw new ProofGapReadError("unavailable");
  const selected = new Map<string, ProofGapRecord>();
  const omitted = new Set<ProofGapsResponse["omitted"][number]>();
  const pages = [history, nominalOpen].map((result) => {
    const page = ProofGapsResponseSchema.parse(result.face);
    if (
      page.problem_id !== problem ||
      page.cursor !== cursor ||
      page.after !== 0 ||
      page.target !== null ||
      page.gaps.length > 8
    )
      throw new ProofGapReadError("unavailable");
    let previous = 0;
    for (const gap of page.gaps) {
      if (
        gap.gap_id !== `G-${gap.filing.seq}` ||
        gap.filing.seq <= previous ||
        gap.filing.seq > gap.last_event.seq ||
        gap.last_event.seq > cursor
      )
        throw new ProofGapReadError("unavailable");
      previous = gap.filing.seq;
      const existing = selected.get(gap.gap_id);
      // Current content withdrawal may race the two reads. Conflicting copies
      // cannot lend one another a known status or a now-withheld body.
      if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(gap))
        throw new ProofGapReadError("unavailable");
      selected.set(gap.gap_id, gap);
    }
    const last = Math.max(previous, ...(result.leftOut ?? []));
    if (
      (page.next_after !== null &&
        (page.next_after !== last || page.next_after <= 0 || page.next_after > cursor)) ||
      (page.next_after !== null) !== page.omitted.includes("page_limit")
    )
      throw new ProofGapReadError("unavailable");
    for (const reason of page.omitted) if (reason !== "page_limit") omitted.add(reason);
    return page;
  });
  return {
    gaps: [...selected.values()].sort(
      (a, b) =>
        Number(b.status === "open" && b.content !== null) -
          Number(a.status === "open" && a.content !== null) || a.filing.seq - b.filing.seq,
    ),
    omitted: [...omitted],
    history_next_after: pages[0]?.next_after ?? null,
    nominal_open_next_after: pages[1]?.next_after ?? null,
  };
}

/** Decode statements already included in a caller-owned read transaction.
 * The canonical write schemas and response contract stay shared with /gaps. */
export async function decodeProofGapSnapshot(
  batch: readonly { results: unknown[] }[],
  problem: string,
  query: ProofGapsQuery & { through: number },
) {
  const result = await composeProofGapSnapshot(batch, problem, query, decoders);
  return { ...result, face: ProofGapsResponseSchema.parse(result.face) };
}
