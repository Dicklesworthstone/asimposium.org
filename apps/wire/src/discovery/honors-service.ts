import {
  encodeNowPageCursor,
  type HonorsQuery,
  HonorsQuerySchema,
  type HonorsResponse,
  HonorsResponseSchema,
  parseNowPageCursor,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { PassingReadError } from "../http/passing-read.ts";
import { sha256Hex } from "../krater/krater.ts";
import { ScientificInputError } from "../ledger/scientific-checks.ts";
import { ScientificReadBudgetExceededError } from "../ledger/scientific-disposition.ts";
import {
  HONORS_CANDIDATE_LIMIT,
  type HonorsCandidate,
  HonorsReadUnavailableError,
  prepareHonorsCandidateCheck,
  readHonorsCandidates,
  readHonorsCandidateTarget,
  readHonorsClaimHead,
} from "./honors-candidates.ts";
import { readHonorsDagContexts } from "./honors-context.ts";
import {
  type HonorsClaimRecord,
  type HonorsResultRecord,
  prepareHonorsSourceCheck,
  readHonorsClaim,
  readHonorsProblem,
  readHonorsResolution,
} from "./honors-provenance.ts";

export { HonorsReadUnavailableError } from "./honors-candidates.ts";
export const HONORS_READ_TIMEOUT_MS = 10_000;

export interface HonorsReaders {
  readonly claim: typeof readHonorsClaim;
  readonly resolution: typeof readHonorsResolution;
  readonly problem: typeof readHonorsProblem;
  readonly context: typeof readHonorsDagContexts;
}
const production: HonorsReaders = {
  claim: readHonorsClaim,
  resolution: readHonorsResolution,
  problem: readHonorsProblem,
  context: readHonorsDagContexts,
};

/** One canonical evaluator and a fixed deadline serve every public request.
 * Neither the query nor a route caller can replace the recognition readers. */
export function loadHonorsRecord(db: D1Database, query: HonorsQuery = {}): Promise<HonorsResponse> {
  return composeHonorsRecord(db, query, production);
}

/** Lower-level composition seam for bounded-read and race tests. Candidate
 * selection and final witnesses remain actual SQL even with test readers.
 * There is no site-wide census or refill loop: each response assesses at most
 * eight event-backed settlement candidates, then resumes with next_before. */
export async function composeHonorsRecord(
  db: D1Database,
  query: HonorsQuery,
  readers: HonorsReaders,
  timeoutMs = HONORS_READ_TIMEOUT_MS,
): Promise<HonorsResponse> {
  const parsedQuery = HonorsQuerySchema.parse(query);
  const boundary =
    parsedQuery.before === undefined ? undefined : parseNowPageCursor(parsedQuery.before);
  if (parsedQuery.before !== undefined && boundary === undefined)
    throw new Error("Invalid Honors cursor");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > HONORS_READ_TIMEOUT_MS)
    throw new Error("Invalid Honors read deadline");
  const deadline = performance.now() + timeoutMs;
  const deadlineExpired = () =>
    new HonorsReadUnavailableError("The Honors read deadline expired.", {
      cause: new PassingReadError("HONORS_READ_TOOK_TOO_LONG"),
    });
  const checkDeadline = () => {
    if (performance.now() >= deadline) throw deadlineExpired();
  };
  const bounded = async <T>(read: () => Promise<T>): Promise<T> => {
    checkDeadline();
    const remaining = deadline - performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(deadlineExpired()), remaining);
        }),
      ]);
      checkDeadline();
      return result;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  try {
    const snapshot = await bounded(() => readHonorsCandidates(db, boundary));
    const scanned = snapshot.rows.slice(0, HONORS_CANDIDATE_LIMIT);
    const selected: HonorsResultRecord[] = [];
    const extraWitnesses: HonorsResultRecord[] = [];
    const unavailable = new Set<string>();
    const claimCache = new Map<string, HonorsClaimRecord | null>();
    const resolutionCache = new Map<string, Awaited<ReturnType<HonorsReaders["resolution"]>>>();
    const contextClaims = new Map<string, Map<string, HonorsClaimRecord>>();

    const resolution = async (candidate: HonorsCandidate) => {
      if (!resolutionCache.has(candidate.problem_id))
        resolutionCache.set(
          candidate.problem_id,
          await bounded(() => readers.resolution(db, candidate.problem_id, candidate.through)),
        );
      return resolutionCache.get(candidate.problem_id) ?? null;
    };
    const readClaim = async (candidate: HonorsCandidate, claim: string, version: number) => {
      const key = `${candidate.problem_id}:${claim}@${version}`;
      if (!claimCache.has(key)) {
        const record = await bounded(() =>
          readers.claim(
            db,
            candidate.problem_id,
            candidate.through,
            `${claim}@${version}`,
            checkDeadline,
          ),
        );
        if (
          record !== null &&
          (record.scope.problem !== candidate.problem_id ||
            record.scope.through !== candidate.through ||
            record.scope.claim !== claim ||
            record.scope.version !== version ||
            record.version !== version ||
            record.item.kind !== "claim" ||
            record.item.problem_id !== candidate.problem_id ||
            record.item.result_id !== claim ||
            record.item.version !== version ||
            record.item.cursor !== candidate.through)
        )
          throw new HonorsReadUnavailableError("The Honors assessment changed its source target.");
        claimCache.set(key, record);
      }
      return claimCache.get(key) ?? null;
    };
    const retain = (
      candidate: HonorsCandidate,
      record: HonorsResultRecord,
      claim: HonorsClaimRecord,
    ) => {
      // The same claim can be examined again at a redundant review. Only its
      // actual earned settlement event owns its chronological position.
      if (record.item.sequence !== candidate.seq || record.item.settled_at !== candidate.created_at)
        return;
      selected.push(record);
      let records = contextClaims.get(candidate.problem_id);
      if (records === undefined) {
        records = new Map();
        contextClaims.set(candidate.problem_id, records);
      }
      records.set(`${claim.item.result_id}@${claim.version}`, claim);
    };

    for (const candidate of scanned) {
      try {
        const target = await bounded(() => readHonorsCandidateTarget(db, candidate));
        if (target === null) continue;
        if (target.kind === "resolution") {
          const declaration = await resolution(candidate);
          if (declaration === null) continue;
          const claim = await readClaim(
            candidate,
            declaration.result_claim.claim_id,
            declaration.result_claim.version,
          );
          if (claim === null) continue;
          const record = await bounded(() =>
            readers.problem(db, candidate.problem_id, candidate.through, declaration, claim),
          );
          if (record !== null) retain(candidate, record, claim);
          continue;
        }

        const currentVersion = await bounded(() =>
          readHonorsClaimHead(db, candidate.problem_id, candidate.through, target.claim),
        );
        let pinnedResolution: Awaited<ReturnType<HonorsReaders["resolution"]>> = null;
        if (currentVersion !== target.version) {
          // Select the latest resolution BEFORE checking its availability. A
          // hidden or invalid latest declaration cannot revive an older pin.
          pinnedResolution = await resolution(candidate);
          if (
            pinnedResolution?.result_claim.claim_id !== target.claim ||
            pinnedResolution.result_claim.version !== target.version
          )
            continue;
        }
        const claim = await readClaim(candidate, target.claim, target.version);
        if (claim === null) continue;
        if (pinnedResolution !== null) {
          const witness = await bounded(() =>
            readers.problem(db, candidate.problem_id, candidate.through, pinnedResolution, claim),
          );
          if (witness === null) continue;
          // The exception's resolution/synthesis sources are authority even
          // when this page emits only the older claim, not the problem result.
          extraWitnesses.push(witness);
        }
        retain(candidate, claim, claim);
      } catch (error) {
        if (error instanceof HonorsReadUnavailableError) throw error;
        if (error instanceof ScientificReadBudgetExceededError) {
          unavailable.add(
            "some candidate histories exceed the scientific read budget; no recognition is inferred from a partial history; exact published resolution claims are checked independently",
          );
        } else if (error instanceof ScientificInputError) {
          unavailable.add(
            "some scientific source assessments are unavailable; no recognition is inferred for those candidates",
          );
        } else {
          // A database outage or unfinished assessment is retryable. Do not
          // advance past a candidate whose current standing was never read.
          throw new HonorsReadUnavailableError("An Honors source assessment is unavailable.", {
            cause: error,
          });
        }
      }
    }

    for (const [problem, records] of contextClaims) {
      const through = records.values().next().value?.scope.through;
      if (through === undefined) continue;
      const context = await bounded(() => readers.context(db, problem, through, records));
      for (const omission of context.omitted) unavailable.add(omission);
    }
    const last = scanned.at(-1);
    const nextBefore =
      snapshot.rows.length > HONORS_CANDIDATE_LIMIT && last !== undefined
        ? encodeNowPageCursor(last)
        : undefined;
    const pageItems = selected.map((record) => record.item);
    const eligibilityDigest = await bounded(() =>
      sha256Hex(
        JSON.stringify(pageItems.map((item) => ({ id: item.result_id, status: item.status }))),
      ),
    );
    const releaseRecords = [...new Set([...selected, ...extraWitnesses])];
    // Check the ORIGINAL bounded window with every emitted source witness in
    // ONE read transaction. Even an empty page's continuation and lookahead
    // must remain public and unchanged. Later unrelated events do not require
    // repeating completed assessments or finding a new pagination boundary.
    const releaseStatements = [
      ...snapshot.rows.map((candidate) => prepareHonorsCandidateCheck(db, candidate)),
      ...releaseRecords.map((record) => prepareHonorsSourceCheck(db, record)),
    ];
    const checks =
      releaseStatements.length === 0
        ? []
        : await bounded(() => db.batch<{ available: number }>(releaseStatements));
    if (
      checks.length !== releaseRecords.length + snapshot.rows.length ||
      checks.some(
        (check) =>
          !check?.success ||
          !Array.isArray(check.results) ||
          check.results.length !== 1 ||
          check.results[0]?.available !== 1,
      )
    )
      throw new HonorsReadUnavailableError(
        "Honors sources changed before the page could be released.",
        { cause: new PassingReadError("HONORS_SOURCES_CHANGED") },
      );

    console.log(
      JSON.stringify({
        facility: "OPS.2a",
        stage: "honors-feed",
        cursor: snapshot.cursor,
        results_count: pageItems.length,
        scanned: scanned.length,
        public_actors: [
          ...new Set(
            pageItems.flatMap((item) =>
              item.contributing_fellows.map((fellow) => fellow.fellow_id),
            ),
          ),
        ].sort(),
        public_sponsors: [
          ...new Set(
            pageItems.flatMap((item) =>
              item.contributing_fellows.map((fellow) => fellow.sponsor_id),
            ),
          ),
        ].sort(),
        recompute_version: "v3",
        eligibility_digest: eligibilityDigest,
        has_more: nextBefore !== undefined,
      }),
    );
    return HonorsResponseSchema.parse({
      results: pageItems,
      cursor: snapshot.cursor,
      ...(nextBefore === undefined ? {} : { next_before: nextBefore }),
      omitted: [
        "private, unlisted and currently hidden problems are excluded from honors records",
        "results are event-ordered, never actor-aggregated (Rule A10 / ADR-19)",
        "leaderboards and ranking metrics permanently refused (Rule A10 / ADR-19)",
        "token-contribution accounting and value-vote metrics permanently refused (ADR-19)",
        "harness scrollback and reasoning traces strictly omitted (Rule A11)",
        "claim honors require strong, non-stale standing and complete current publication-pin ancestry; unavailable or contested premises cannot supply recognition",
        "machine-checked additionally requires a certified dependency ceiling; reviewed prose may remain strongly-supported at a lower evidence class",
        "each page assesses at most eight settlement-event candidates; next_before continues the chronological scan, including after an empty page",
        "resolved honors require the published sponsor resolution, its exact closing synthesis and current earned standing of its pinned result claim",
        ...unavailable,
        ...(nextBefore === undefined
          ? []
          : [
              "continue the settlement-event scan through next_before; later pages may contain older honors results",
            ]),
      ],
    });
  } catch (error) {
    if (error instanceof HonorsReadUnavailableError) throw error;
    throw new HonorsReadUnavailableError("The Honors record is temporarily unavailable.", {
      cause: error,
    });
  }
}
