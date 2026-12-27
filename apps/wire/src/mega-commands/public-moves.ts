import {
  generateMoveTemplatesDocument,
  getMoveTemplate,
  type MoveDiscoveryOmission,
  type NextMoveCandidate,
  NextMoveCandidateSchema,
  ProblemIdSchema,
  PUBLIC_MOVES_PAGE_SIZE,
  PublicLedgerProblemIdSchema,
  type PublicMovesQuery,
  type PublicMovesResponse,
  PublicMovesResponseSchema,
  type PublicProblemMoves,
  PublicProblemMovesSchema,
  type PublicProblemNeed,
} from "@asimposium/contracts";
import { isIdentifier } from "@asimposium/contracts/identifiers";
import type { ReviewQueueItem, ReviewQueueResponse } from "@asimposium/contracts/review-queue";
import type { D1Database } from "@cloudflare/workers-types";
import { FEATURED_PROBLEMS } from "../discovery/featured-problems.ts";
import {
  offScopeClaimSql,
  offScopeProblemSql,
  offScopePublicationSql,
  sessionProblemIdSql,
} from "../discovery/public-scope.ts";
import { loadReviewQueue } from "../discovery/review-queue-service.ts";
import {
  checkedD1Rows,
  eventContentHiddenSql,
  hiddenByContentControlSql,
} from "../krater/public-content.ts";
import { loadLiveHypotheses } from "../ledger/hypotheses-service.ts";
import {
  type PublishedProblemFormulation,
  readPublishedProblemFormulation,
} from "../ledger/problem-formulation-read.ts";
import { selectBackToObjectMove } from "./back-to-object-moves.ts";
import { selectNormalizeConflictMove } from "./conflict-moves.ts";
import { selectRecordDeadEndMove } from "./dead-end-moves.ts";
import { composeDiscriminateMove } from "./discriminate-moves.ts";
import { selectCollapseDuplicateMove } from "./duplicate-moves.ts";
import { selectFormalizeMove } from "./formalize-moves.ts";
import { loadFormalizationFrictionMove } from "./friction-moves-service.ts";
import { loadProofGapMove } from "./gap-moves-service.ts";
import { selectThirdAlternative } from "./hypothesis-moves.ts";
import { selectKillOrStandMove } from "./kill-moves.ts";
import {
  firstClaimMove,
  loadLedgerMoveQueue,
  loadReplacementClaimMove,
  type ReplacementClaimMoveResult,
  replacementClaimMoveStillCurrent,
  selectPublicLedgerMoves,
} from "./ledger-moves.ts";
import {
  ExampleScanEndedError,
  loadFeaturedProblems,
  loadLivingExample,
} from "./living-example.ts";
import { compareMovePriority, selectTriageMove, uniqueMoves } from "./move-selection.ts";
import { loadPublicNeeds } from "./public-needs.ts";
import { loadPublicRetryMove, type PublicRetryReference } from "./public-retry-moves.ts";
import { selectReanchorMove } from "./reanchor-moves.ts";
import { selectSharpenStatementMove } from "./sharpen-moves.ts";
import { selectSynthesizeMove } from "./synthesize-moves.ts";

export const PUBLIC_MOVES_BOUNDARY =
  "public-needs-v2: canonical back-to-the-object, statement-sharpening, review, refutation, hypothesis counterevidence (kill-or-stand), formalization-friction, proof-gap, listed-problem retry-dead-end, normalize-conflict, collapse-duplicate, re-anchor, load-bearing formalization, third-alternative, discrimination-draft, record-dead-end, synthesize and state-claim selectors for an empty or canonically exhausted claim frontier (17/18 moves; session-private idle-close remains authenticated-only). At most two review pages and the selectors' own bounded inputs per problem. Identity-specific work, private sessions and workshop contents are not examined. Read the pinned public inputs, then use authenticated /v1/p/:id/next to check your eligibility. Discovery grants no write permission, assignment, reservation or scientific standing.";
export const GLOBAL_MOVES_BOUNDARY = `${PUBLIC_MOVES_BOUNDARY} Each live page examines at most ${PUBLIC_MOVES_PAGE_SIZE} listed working problems in ASCII ID order. Older problems whose identifier no session accepts are not examined. Off-scope formulations and scientific inputs are excluded from global recommendations; known public problem reads remain available. Canonical move priority and review consequence rank the examined needs, not popularity. Each problem has its own captured cursor; next_after continues the admission order, not a global optimum or frozen global snapshot.`;

export const PUBLIC_MOVE_PROBLEM_CONCURRENCY = 2;
export const PUBLIC_MOVE_SELECTOR_CONCURRENCY = 4;

type SelectorScheduler = <T>(read: () => Promise<T>) => Promise<T>;

/** One request owns this queue, including all of its admitted problems. A
 * completed or rejected read hands its slot to the oldest waiting selector;
 * no problem can multiply the request's outstanding selector work. */
function createSelectorScheduler(): SelectorScheduler {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(read: () => Promise<T>): Promise<T> => {
    if (active === PUBLIC_MOVE_SELECTOR_CONCURRENCY)
      await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await read();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const READ_ONLY_VIEWER = {
  role: "none" as const,
  effective_permissions: {
    read: true as const,
    session_open: false as const,
    workshop_push: false as const,
    promote: false as const,
    review: false as const,
  },
};

interface MoveHead {
  id: string;
  cursor: number;
  status: string;
  admission_mode: string;
  unlisted: number;
  has_claims: number;
  current_statement_version: number;
  controls_revision: number;
}
const HEAD_COLUMNS = `p.id, p.public_seq AS cursor, p.status, p.admission_mode, p.unlisted, p.current_statement_version,
  EXISTS (SELECT 1 FROM events e WHERE e.problem_id = p.id AND e.seq <= p.public_seq
    AND e.object_kind = 'claim' AND e.type IN ('claim.created','claim.revised')) AS has_claims,
  COALESCE((SELECT MAX(cc.rowid) FROM content_controls cc WHERE cc.problem_id = p.id),0)
    AS controls_revision`;
export const PUBLIC_MOVE_HEAD_SQL = `SELECT ${HEAD_COLUMNS} FROM problems p
  WHERE p.id = ? AND p.status != 'private-draft' AND (p.unlisted = 0 OR ? = 1)
    AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}`;
export const PUBLIC_MOVE_DISCOVERY_SQL = `SELECT ${HEAD_COLUMNS} FROM problems p
  WHERE p.id > ? AND p.unlisted = 0
    AND ${sessionProblemIdSql("p.id")}
    AND p.status IN ('active','dormant','under-result-review','sharpening')
    AND p.admission_mode <> 'archived-read-only'
    AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
    AND NOT ${offScopeProblemSql("p.id", "p.public_seq")}
  ORDER BY p.id COLLATE BINARY LIMIT ?`;

/** Revalidate exact canonical publication pins, never any event that happens
 * to share an object/version. Claim references without an explicit pin resolve
 * their publication before applying present-day availability controls. */
function publicationReferencesSql(globalDiscovery: boolean): string {
  return `WITH cut AS (SELECT ? AS problem_id, ? AS cursor)
  SELECT COUNT(*) AS missing FROM json_each(?) target CROSS JOIN cut
  WHERE NOT EXISTS (
    SELECT 1 FROM events e JOIN event_content c ON c.event_id = e.id
      AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
    WHERE e.problem_id = cut.problem_id AND e.seq <= cut.cursor
      AND e.object_id = json_extract(target.value,'$.id')
      AND e.object_kind = json_extract(target.value,'$.kind')
      AND (json_extract(target.value,'$.version') IS NULL
        OR e.object_version = json_extract(target.value,'$.version'))
      AND e.id = COALESCE(json_extract(target.value,'$.event_id'), (
        SELECT source.id FROM events source
        WHERE source.problem_id = cut.problem_id
          AND source.object_kind = json_extract(target.value,'$.kind')
          AND source.object_id = json_extract(target.value,'$.id')
          AND (json_extract(target.value,'$.version') IS NULL
            OR source.object_version = json_extract(target.value,'$.version'))
          AND (json_extract(target.value,'$.kind') != 'claim'
            OR source.type IN ('claim.created','claim.revised'))
          AND source.seq <= cut.cursor
        ORDER BY source.seq DESC LIMIT 1
      ))
      AND (json_extract(target.value,'$.seq') IS NULL OR e.seq = json_extract(target.value,'$.seq'))
      AND (json_extract(target.value,'$.payload_sha256') IS NULL
        OR e.payload_sha256 = json_extract(target.value,'$.payload_sha256'))
      AND NOT ${eventContentHiddenSql("e")}
      ${
        globalDiscovery
          ? `AND NOT ${offScopePublicationSql("e.id")}
      AND (e.object_kind != 'claim' OR NOT ${offScopeClaimSql("e.problem_id", "e.object_id", "cut.cursor")})`
          : ""
      }
  )`;
}
export const PUBLIC_MOVE_REFERENCES_SQL = publicationReferencesSql(false);
export const GLOBAL_MOVE_REFERENCES_SQL = publicationReferencesSql(true);

interface PublicationReference {
  id: string;
  kind: PublicRetryReference["kind"] | "hypothesis" | "relation";
  version?: number;
  event_id?: string;
  seq?: number;
  payload_sha256?: string;
}

function validHead(row: MoveHead): boolean {
  return (
    PublicLedgerProblemIdSchema.safeParse(row.id).success &&
    Number.isSafeInteger(row.cursor) &&
    row.cursor >= 0 &&
    Number.isSafeInteger(row.controls_revision) &&
    row.controls_revision >= 0 &&
    Number.isSafeInteger(row.current_statement_version) &&
    row.current_statement_version >= 1 &&
    (row.unlisted === 0 || row.unlisted === 1) &&
    (row.has_claims === 0 || row.has_claims === 1) &&
    typeof row.status === "string" &&
    ["open", "approval-required", "invite-only", "archived-read-only"].includes(row.admission_mode)
  );
}

function omitted(reason: MoveDiscoveryOmission["reason"], detail: string): MoveDiscoveryOmission {
  return { reason, detail };
}

function emptyProblem(head: MoveHead, omissions: MoveDiscoveryOmission[] = []): PublicProblemMoves {
  return PublicProblemMovesSchema.parse({
    problem_id: head.id,
    viewer: READ_ONLY_VIEWER,
    primary_move: null,
    alternatives: [],
    captured_cursor: head.cursor,
    degraded: omissions.length > 0,
    ...(omissions.length ? { degraded_reason: "MOVES_PARTIAL" } : {}),
    omitted: omissions,
    selection_boundary: PUBLIC_MOVES_BOUNDARY,
  });
}

export interface PublicMoveSelectors {
  queue: typeof loadReviewQueue;
  gaps: typeof loadProofGapMove;
  conflicts: typeof selectNormalizeConflictMove;
  frictions: typeof loadFormalizationFrictionMove;
  formalize: typeof selectFormalizeMove;
  hypotheses: typeof loadLiveHypotheses;
  killOrStand: typeof selectKillOrStandMove;
  formulation: typeof readPublishedProblemFormulation;
  sharpen: typeof selectSharpenStatementMove;
  replacementClaims?: typeof loadReplacementClaimMove;
  // Additional public-eligible move selectors (idle-close stays authenticated-only).
  duplicates?: typeof selectCollapseDuplicateMove;
  deadEnds?: typeof selectRecordDeadEndMove;
  synthesize: typeof selectSynthesizeMove;
  retry: typeof loadPublicRetryMove;
  reanchor?: typeof selectReanchorMove;
  backToObject?: typeof selectBackToObjectMove;
  needs?: typeof loadPublicNeeds;
  example?: typeof loadLivingExample;
  featured?: (db: D1Database) => ReturnType<typeof loadFeaturedProblems>;
}
const production: PublicMoveSelectors = {
  queue: loadReviewQueue,
  gaps: loadProofGapMove,
  conflicts: selectNormalizeConflictMove,
  frictions: loadFormalizationFrictionMove,
  formalize: selectFormalizeMove,
  hypotheses: loadLiveHypotheses,
  killOrStand: selectKillOrStandMove,
  formulation: readPublishedProblemFormulation,
  sharpen: selectSharpenStatementMove,
  replacementClaims: loadReplacementClaimMove,
  duplicates: selectCollapseDuplicateMove,
  deadEnds: selectRecordDeadEndMove,
  synthesize: selectSynthesizeMove,
  retry: loadPublicRetryMove,
  reanchor: selectReanchorMove,
  backToObject: selectBackToObjectMove,
  needs: loadPublicNeeds,
  example: loadLivingExample,
  featured: (db) => loadFeaturedProblems(db, FEATURED_PROBLEMS),
};

interface SelectedProblem {
  face: PublicProblemMoves;
  items: ReviewQueueItem[];
}

async function selectProblem(
  db: D1Database,
  head: MoveHead,
  now: number,
  selectors: PublicMoveSelectors,
  globalDiscovery = false,
  schedule: SelectorScheduler = createSelectorScheduler(),
): Promise<SelectedProblem> {
  if (
    head.admission_mode === "archived-read-only" ||
    !["active", "dormant", "under-result-review", "sharpening"].includes(head.status)
  )
    return { face: emptyProblem(head), items: [] };
  const omissions: MoveDiscoveryOmission[] = [];
  const candidates: NextMoveCandidate[] = [];
  let items: ReviewQueueItem[] = [];
  let formulation: PublishedProblemFormulation | undefined;
  let replacement: ReplacementClaimMoveResult | undefined;
  const hypothesisPins = new Map<string, PublicationReference[]>();
  const retryPins = new Map<NextMoveCandidate, PublicRetryReference[]>();
  // Reads overlap, but candidate ties, deduplication and omissions retain the
  // selector declaration order. All started work drains before scope rechecks.
  const reads: Promise<() => void>[] = [];
  const collect = (result: { move: NextMoveCandidate | null; degraded: boolean }, name: string) => {
    if (result.move) candidates.push(result.move);
    if (result.degraded)
      omissions.push(
        omitted(
          "selector_unavailable",
          `${name} selection is incomplete within its canonical input bounds.`,
        ),
      );
  };
  const attempt = (
    name: string,
    run: () => Promise<{ move: NextMoveCandidate | null; degraded: boolean }>,
  ): Promise<() => void> =>
    schedule(run).then(
      (result) => () => collect(result, name),
      () => () => {
        omissions.push(
          omitted("selector_unavailable", `${name} inputs are temporarily unavailable.`),
        );
      },
    );

  if (head.has_claims === 0 || head.status === "sharpening") {
    try {
      formulation = await schedule(() => selectors.formulation(db, head.id, head.cursor));
      if (formulation?.problem.current_statement_version !== head.current_statement_version)
        formulation = undefined;
    } catch {
      /* A retained projection is not a fallback publication. */
    }
    if (!formulation)
      omissions.push(
        omitted(
          "content_unavailable",
          "The current published problem formulation could not be verified. Statement work was withheld.",
        ),
      );
  }
  if (head.status === "sharpening") {
    if (formulation)
      reads.push(
        attempt("Statement sharpening", () => selectors.sharpen(db, head.id, head.cursor)),
      );
  } else if (head.has_claims === 0) {
    if (formulation) {
      const move = firstClaimMove(
        head.id,
        head.cursor,
        formulation.problem.current_statement_version,
        getMoveTemplate("state-claim"),
      );
      if (move) candidates.push(move);
    }
  } else {
    // Share exact admissions with formalization instead of independently
    // sampling another queue or evaluating scientific standing a second way.
    const pages = new Map<string, Promise<ReviewQueueResponse>>();
    const queue: typeof loadReviewQueue = async (database, query, snapshot) => {
      const scope = globalDiscovery
        ? { ...snapshot, problemId: head.id, through: head.cursor, excludeOffScope: true }
        : snapshot;
      const key = JSON.stringify([
        query,
        scope?.problemId,
        scope?.through,
        scope?.includeUnlisted === true,
        scope?.excludeOffScope === true,
      ]);
      if (database !== db) return selectors.queue(database, query, scope);
      let result = pages.get(key);
      if (!result) {
        // Store before invocation so concurrent consumers share both an
        // in-flight page and its failure. A new request gets a fresh cache.
        result = Promise.resolve().then(() => selectors.queue(database, query, scope));
        pages.set(key, result);
      }
      return result;
    };
    const ledger = schedule(() =>
      loadLedgerMoveQueue(db, head.id, { loadQueue: queue }, head.cursor, {
        includeUnlisted: head.unlisted === 1,
      }),
    ).then(
      (result) => ({ ok: true as const, result }),
      () => ({ ok: false as const }),
    );
    const replacementClaims = selectors.replacementClaims;
    reads.push(
      ledger.then((outcome) => () => {
        if (!outcome.ok) {
          omissions.push(
            omitted("selector_unavailable", "Canonical review inputs are temporarily unavailable."),
          );
          return;
        }
        items = outcome.result.items;
        candidates.push(...selectPublicLedgerMoves(items, getMoveTemplate));
        if (outcome.result.degraded)
          omissions.push(
            omitted(
              "content_unavailable",
              "Some canonical review admissions could not be examined; read the public review queue for further work.",
            ),
          );
      }),
      ledger.then((outcome) =>
        outcome.ok &&
        replacementClaims &&
        outcome.result.items.length === 0 &&
        !outcome.result.degraded &&
        outcome.result.continuation === null
          ? attempt("New claim route", async () => {
              replacement = await replacementClaims(
                db,
                head.id,
                head.cursor,
                head.current_statement_version,
                getMoveTemplate("state-claim"),
                { excludeOffScope: globalDiscovery },
              );
              if (replacement.move) formulation = replacement.formulation;
              return replacement;
            })
          : () => {},
      ),
      ledger.then((outcome) =>
        outcome.ok
          ? attempt("Formalization friction", () =>
              selectors.frictions(db, head.id, head.cursor, outcome.result.items),
            )
          : () => {},
      ),
    );
    const formalization = attempt("Load-bearing formalization", () =>
      selectors.formalize(
        db,
        head.id,
        head.cursor,
        {
          load: (database, problem, cursor, after) =>
            queue(
              database,
              { problem, ...(after === undefined ? {} : { after }) },
              { problemId: problem, through: cursor, includeUnlisted: head.unlisted === 1 },
            ),
          template: () => getMoveTemplate("formalize"),
        },
        { includeUnlisted: head.unlisted === 1 },
      ),
    );
    reads.push(
      // Formalization may share a pending queue page, but an unavailable
      // canonical admission still withholds both dependent recommendations.
      Promise.all([ledger, formalization]).then(([outcome, update]) =>
        outcome.ok ? update : () => {},
      ),
      attempt("Proof gap", () =>
        selectors.gaps(db, head.id, head.cursor, now, { excludeOffScope: globalDiscovery }),
      ),
      attempt("Conflict normalization", () =>
        selectors.conflicts(db, head.id, head.cursor, { excludeOffScope: globalDiscovery }),
      ),
    );
  }
  if (head.status !== "sharpening")
    reads.push(
      schedule(async () => {
        const hypotheses = await selectors.hypotheses(db, head.id, head.cursor);
        if (hypotheses && hypotheses.unlisted !== (head.unlisted === 1))
          throw new Error("PUBLIC_MOVE_HYPOTHESES_SCOPE_CHANGED");
        const thirdAlternative = selectThirdAlternative(head.id, head.cursor, hypotheses, () =>
          getMoveTemplate("third-alternative"),
        );
        const discriminate = composeDiscriminateMove(head.id, head.cursor, hypotheses, () =>
          getMoveTemplate("discriminate"),
        );
        return () => {
          for (const item of hypotheses?.face.hypotheses ?? []) {
            hypothesisPins.set(
              item.hypothesis_id,
              [item.publication, item.last_event].map((pin) => ({
                id: item.hypothesis_id,
                kind: "hypothesis",
                version: 1,
                event_id: pin.event_id,
                seq: pin.seq,
                payload_sha256: pin.payload_sha256,
              })),
            );
          }
          collect(thirdAlternative, "Third alternative");
          collect(discriminate, "Discrimination");
        };
      }).catch(() => () => {
        omissions.push(
          omitted(
            "selector_unavailable",
            "Canonical active-hypothesis inputs are temporarily unavailable.",
          ),
        );
      }),
    );

  if (head.status !== "sharpening")
    reads.push(
      attempt("Hypothesis counterevidence", () =>
        selectors.killOrStand(db, head.id, head.cursor, { excludeOffScope: globalDiscovery }),
      ),
    );

  // Additional public-eligible scientific moves. Session-private idle-close
  // remains strictly authenticated-only. Conflict normalization is attempted
  // above with the review-queue cut.
  if (head.status !== "sharpening" && head.has_claims > 0) {
    if (selectors.duplicates) {
      reads.push(
        attempt("Duplicate collapse", () => selectors.duplicates!(db, head.id, head.cursor)),
      );
    }
    if (selectors.deadEnds) {
      reads.push(attempt("Dead-end record", () => selectors.deadEnds!(db, head.id, head.cursor)));
    }
    if (selectors.reanchor) {
      reads.push(
        attempt("Statement re-anchor", () => selectors.reanchor!(db, head.id, null, head.cursor)),
      );
    }
  }
  if (head.status !== "sharpening") {
    if (head.unlisted === 0)
      reads.push(
        attempt("Changed negative-result condition", async () => {
          const result = await selectors.retry(db, head.id, head.cursor, globalDiscovery);
          if (result.move) retryPins.set(result.move, result.references);
          return result;
        }),
      );
    reads.push(attempt("Synthesis", () => selectors.synthesize(db, head.id, head.cursor)));
    if (selectors.backToObject)
      reads.push(
        attempt("Back-to-the-object ceremony breaker", () =>
          selectors.backToObject!(db, head.id, head.cursor, head.status, {
            mode: "public",
            now,
            includeUnlisted: head.unlisted === 1,
            excludeOffScope: globalDiscovery,
          }),
        ),
      );
  }

  for (const update of await Promise.all(reads)) update();

  const safe = candidates.filter((move) => {
    const preparation = move.contract.preparation as Record<string, unknown> | undefined;
    return (
      NextMoveCandidateSchema.safeParse(move).success &&
      move.refs[0] === head.id &&
      preparation?.problem_id === head.id &&
      preparation.captured_cursor === head.cursor
    );
  });
  if (safe.length !== candidates.length)
    omissions.push(
      omitted(
        "snapshot_changed",
        "A recommendation did not match the captured public problem cut and was withheld.",
      ),
    );
  const references = (move: NextMoveCandidate): PublicationReference[] => {
    if (move.move === "retry-dead-end") {
      const pins = retryPins.get(move);
      if (!pins?.length) throw new Error("PUBLIC_MOVE_RETRY_PINS_UNAVAILABLE");
      return pins;
    }
    const refs: PublicationReference[] = [];
    if (formulation && ["state-claim", "sharpen-statement"].includes(move.move))
      refs.push({
        id: head.id,
        kind: "problem",
        version: head.current_statement_version,
        ...formulation.publication,
      });
    const preparation = move.contract.preparation as Record<string, unknown>;
    const pinned = new Map<string, PublicationReference>();
    for (const [key, kind, field] of [
      ["target_pin", "claim", "claim_id"],
      ["claim_a_pin", "claim", "claim_id"],
      ["claim_b_pin", "claim", "claim_id"],
      ["relation_pin", "relation", "relation_id"],
      ["gap_pin", "gap", "gap_id"],
      ["friction_pin", "evidence", "evidence_id"],
      ["hypothesis_pin", "hypothesis", "hypothesis_id"],
      ["evidence_pin", "evidence", "evidence_id"],
      ["dead_end_pin", "dead_end", "dead_end_id"],
    ] as const) {
      const pin = preparation[key] as Record<string, unknown> | undefined;
      if (
        move.move === "normalize-conflict" &&
        ["claim_a_pin", "claim_b_pin", "relation_pin"].includes(key) &&
        !pin
      )
        throw new Error("PUBLIC_MOVE_PIN_INVALID");
      if (!pin) continue;
      if (
        typeof pin[field] !== "string" ||
        typeof pin.event_id !== "string" ||
        typeof pin.seq !== "number" ||
        !Number.isSafeInteger(pin.seq) ||
        typeof pin.payload_sha256 !== "string"
      )
        throw new Error("PUBLIC_MOVE_PIN_INVALID");
      const reference: PublicationReference = {
        id: pin[field],
        kind,
        event_id: pin.event_id,
        seq: pin.seq,
        payload_sha256: pin.payload_sha256,
        ...(typeof pin.version === "number" ? { version: pin.version } : {}),
      };
      // The assertion is supporting provenance; the move's two actionable
      // refs name just the claims. Revalidate all three before serving it.
      if (kind === "relation") refs.push(reference);
      else
        pinned.set(
          `${reference.id}${reference.version === undefined ? "" : `@${reference.version}`}`,
          reference,
        );
    }
    const claimPin = preparation.claim_pin as Record<string, unknown> | undefined;
    if (
      claimPin &&
      typeof preparation.claim_id === "string" &&
      typeof preparation.base_version === "number" &&
      typeof claimPin.event_id === "string" &&
      typeof claimPin.seq === "number" &&
      Number.isSafeInteger(claimPin.seq) &&
      typeof claimPin.payload_sha256 === "string"
    ) {
      const reference: PublicationReference = {
        id: preparation.claim_id,
        kind: "claim",
        version: preparation.base_version,
        event_id: claimPin.event_id,
        seq: claimPin.seq,
        payload_sha256: claimPin.payload_sha256,
      };
      pinned.set(`${reference.id}@${reference.version}`, reference);
    }
    const dependencies = preparation.dependency_focus as Record<string, unknown> | undefined;
    const paths = [dependencies?.dependency_path, dependencies?.limiting_path].flatMap((path) =>
      Array.isArray(path) ? path : [],
    );
    for (const ref of new Set([...move.refs.slice(1), ...paths])) {
      if (typeof ref !== "string") throw new Error("PUBLIC_MOVE_REFERENCE_INVALID");
      if (ref === head.id) continue;
      if (ref === `S@${head.current_statement_version}`) continue;
      const exact = pinned.get(ref);
      const hypotheses = hypothesisPins.get(ref);
      if (exact) refs.push(exact);
      else if (hypotheses) refs.push(...hypotheses);
      else {
        const [id = "", version] = ref.split("@");
        if (isIdentifier("claim-version", ref) && Number.isSafeInteger(Number(version))) {
          refs.push({ id, kind: "claim", version: Number(version) });
        } else if (isIdentifier("evidence", ref)) {
          refs.push({ id: ref, kind: "evidence" });
        } else if (isIdentifier("gap", ref)) {
          refs.push({ id: ref, kind: "gap" });
        } else if (isIdentifier("dead-end", ref)) {
          refs.push({ id: ref, kind: "dead_end" });
        } else if (isIdentifier("claim", ref)) {
          refs.push({ id: ref, kind: "claim" });
        } else {
          throw new Error("PUBLIC_MOVE_REFERENCE_INVALID");
        }
      }
    }
    return refs;
  };
  const uniqueCandidates = uniqueMoves(safe);
  const unique: NextMoveCandidate[] = [];
  const referenceSets = new Map<NextMoveCandidate, PublicationReference[]>();
  for (const move of uniqueCandidates) {
    try {
      referenceSets.set(move, references(move));
      unique.push(move);
    } catch {
      omissions.push(
        omitted(
          "selector_unavailable",
          `A candidate ${move.move} move had an unsupported publication reference and was withheld.`,
        ),
      );
    }
  }
  let eligible = unique;
  if (globalDiscovery && unique.length > 0) {
    // Check all bounded candidates before ranking so an excluded high-priority
    // input cannot crowd out an eligible alternative. One D1 batch, no new scan.
    const checks = await db.batch<{ missing: number }>(
      unique.map((move) =>
        db
          .prepare(GLOBAL_MOVE_REFERENCES_SQL)
          .bind(head.id, head.cursor, JSON.stringify(referenceSets.get(move))),
      ),
    );
    if (checks.length !== unique.length || checks.some((check) => !check.success))
      throw new Error("PUBLIC_MOVE_SCOPE_UNAVAILABLE");
    eligible = unique.filter((_move, index) => checks[index]?.results[0]?.missing === 0);
    if (eligible.length !== unique.length)
      omissions.push(
        omitted(
          "content_unavailable",
          "Some candidate inputs are unavailable or outside the scope of global recommendations. Published off-scope work remains available through its direct public reads.",
        ),
      );
  }
  const ranked = eligible.sort(compareMovePriority);
  const selected = ranked.slice(0, 3);
  let needs: PublicProblemNeed[] | undefined;
  try {
    needs = await selectors.needs?.(db, head.id, head.cursor, items, ranked);
  } catch {
    omissions.push(
      omitted("selector_unavailable", "The kinds of help needed are temporarily unavailable."),
    );
  }
  if (ranked.length > selected.length)
    omissions.push(
      omitted(
        "selection_limit",
        "Only one primary move and two alternatives are shown; further needs remain in the canonical public reads.",
      ),
    );
  const refs = selected.flatMap((move) => referenceSets.get(move) ?? []);
  const current = await db
    .prepare(PUBLIC_MOVE_HEAD_SQL)
    .bind(head.id, head.unlisted)
    .first<MoveHead>();
  if (!current || JSON.stringify(current) !== JSON.stringify(head))
    return {
      face: emptyProblem(head, [
        omitted(
          "snapshot_changed",
          "Public scope or its ledger/content-control cut changed during selection. Retry this read.",
        ),
      ]),
      items: [],
    };
  if (refs.length > 0) {
    const visible = await db
      .prepare(globalDiscovery ? GLOBAL_MOVE_REFERENCES_SQL : PUBLIC_MOVE_REFERENCES_SQL)
      .bind(head.id, head.cursor, JSON.stringify(refs))
      .first<{ missing: number }>();
    if (visible?.missing !== 0)
      return {
        face: emptyProblem(head, [
          omitted(
            "content_unavailable",
            "A selected public input was withdrawn or hidden during selection. Retry this read.",
          ),
        ]),
        items: [],
      };
  }
  if (needs !== undefined && needs.length > 0) {
    // A claim that was withdrawn or hidden meanwhile takes only its own need with it.
    const claims = [...new Set(needs.map(({ claim }) => claim))];
    const checks = await db.batch<{ missing: number }>(
      claims.map((claim) => {
        const [id, version] = claim.split("@");
        return db
          .prepare(globalDiscovery ? GLOBAL_MOVE_REFERENCES_SQL : PUBLIC_MOVE_REFERENCES_SQL)
          .bind(
            head.id,
            head.cursor,
            JSON.stringify([{ id, kind: "claim", version: Number(version) }]),
          );
      }),
    );
    const readable = new Set(
      claims.filter((_claim, index) => checks[index]?.results[0]?.missing === 0),
    );
    needs = needs.filter(({ claim }) => readable.has(claim));
  }
  if (
    replacement?.move &&
    selected.includes(replacement.move) &&
    !(await replacementClaimMoveStillCurrent(db, head.id, head.cursor, replacement))
  )
    return {
      face: emptyProblem(head, [
        omitted(
          "snapshot_changed",
          "The closed claim routes changed during selection. A new route was withheld; retry this read.",
        ),
      ]),
      items: [],
    };
  return {
    face: PublicProblemMovesSchema.parse({
      ...emptyProblem(head, omissions),
      primary_move: selected[0] ?? null,
      alternatives: selected.slice(1),
      ...(needs === undefined ? {} : { needs }),
    }),
    items,
  };
}

/** Known public URLs may name unlisted work, but never private drafts. */
export async function loadPublicProblemMoves(
  db: D1Database,
  problemId: string,
  options: { now?: number; selectors?: PublicMoveSelectors } = {},
): Promise<PublicProblemMoves | null> {
  if (!ProblemIdSchema.safeParse(problemId).success) return null;
  const head = await db.prepare(PUBLIC_MOVE_HEAD_SQL).bind(problemId, 1).first<MoveHead>();
  if (!head) return null;
  if (!validHead(head)) throw new Error("PUBLIC_MOVE_HEAD_INVALID");
  try {
    return (
      await selectProblem(db, head, options.now ?? Date.now(), options.selectors ?? production)
    ).face;
  } catch {
    return emptyProblem(head, [
      omitted(
        "selector_unavailable",
        "The public scientific inputs for this problem are temporarily unavailable.",
      ),
    ]);
  }
}

/** No credential, membership, private session or workshop read enters this
 * path. All production selectors and scientific ranking are shared with next. */
export async function loadPublicMoves(
  db: D1Database | undefined,
  query: PublicMovesQuery = {},
  options: { now?: number; selectors?: PublicMoveSelectors } = {},
): Promise<PublicMovesResponse> {
  const base = {
    ...generateMoveTemplatesDocument(),
    discovery: {
      scope: "public-needs" as const,
      problems: [] as PublicProblemMoves[],
      scanned: 0,
      next_after: null as string | null,
      degraded: false,
      omitted: [] as MoveDiscoveryOmission[],
      selection_boundary: GLOBAL_MOVES_BOUNDARY,
    } as PublicMovesResponse["discovery"],
  };
  const selectors = options.selectors ?? production;
  /** What the first page adds. Each part is read last, on its own, and may be missing. */
  const frontPage = async (database: D1Database) => {
    if (query.after !== undefined) return;
    try {
      const example = await selectors.example?.(database);
      if (example !== undefined) base.discovery.example = example;
    } catch (error) {
      base.discovery.omitted.push(
        error instanceof ExampleScanEndedError
          ? omitted(
              "selection_limit",
              "No example is named: none of the latest reviews and claims fits the rule, and older ones were not examined.",
            )
          : omitted("selector_unavailable", "The example is temporarily unavailable."),
      );
    }
    try {
      const featured = await selectors.featured?.(database);
      if (featured !== undefined) base.discovery.featured = featured;
    } catch {
      base.discovery.omitted.push(
        omitted("selector_unavailable", "The operator's list is temporarily unavailable."),
      );
    }
  };
  try {
    if (!db) throw new Error("PUBLIC_MOVES_DB_UNAVAILABLE");
    const read = async () =>
      checkedD1Rows(
        await db
          .prepare(PUBLIC_MOVE_DISCOVERY_SQL)
          .bind(query.after ?? "", PUBLIC_MOVES_PAGE_SIZE + 1)
          .all<MoveHead>(),
      );
    const heads = await read();
    if (
      !Array.isArray(heads) ||
      heads.length > PUBLIC_MOVES_PAGE_SIZE + 1 ||
      heads.some(
        (row, index) =>
          !validHead(row) ||
          row.unlisted !== 0 ||
          row.id <= (heads[index - 1]?.id ?? query.after ?? ""),
      )
    )
      throw new Error("PUBLIC_MOVES_HEADS_INVALID");
    const admitted = heads.slice(0, PUBLIC_MOVES_PAGE_SIZE);
    const selected = new Array<SelectedProblem>(admitted.length);
    const schedule = createSelectorScheduler();
    let nextProblem = 0;
    await Promise.all(
      Array.from(
        { length: Math.min(PUBLIC_MOVE_PROBLEM_CONCURRENCY, admitted.length) },
        async () => {
          while (nextProblem < admitted.length) {
            const index = nextProblem++;
            const head = admitted[index]!;
            try {
              selected[index] = await selectProblem(
                db,
                head,
                options.now ?? Date.now(),
                selectors,
                true,
                schedule,
              );
            } catch {
              selected[index] = {
                face: emptyProblem(head, [
                  omitted(
                    "selector_unavailable",
                    "The public scientific inputs for this problem are temporarily unavailable.",
                  ),
                ]),
                items: [],
              };
            }
          }
        },
      ),
    );
    // Check the admission set again after the bounded selector work. A hidden
    // problem must not survive in output, an omission, or a continuation ID.
    if (JSON.stringify(await read()) !== JSON.stringify(heads)) {
      base.discovery.degraded = true;
      base.discovery.omitted.push(
        omitted(
          "snapshot_changed",
          "Public admissions changed during selection. Retry this page; no earlier identifiers or continuation were retained.",
        ),
      );
      return PublicMovesResponseSchema.parse(base);
    }
    const pending = [...selected];
    while (pending.length > 0) {
      const best = selectTriageMove(
        pending.flatMap((row) => (row.face.primary_move ? [row.face.primary_move] : [])),
        pending.flatMap((row) => row.items),
      );
      const index = best ? pending.findIndex((row) => row.face.primary_move === best) : 0;
      const next = pending.splice(Math.max(0, index), 1)[0];
      if (!next) throw new Error("PUBLIC_MOVES_RANKING_UNAVAILABLE");
      base.discovery.problems.push(next.face);
    }
    base.discovery.scanned = admitted.length;
    base.discovery.degraded = selected.some((row) => row.face.degraded);
    if (heads.length > PUBLIC_MOVES_PAGE_SIZE) {
      const boundary = admitted.at(-1);
      if (!boundary) throw new Error("PUBLIC_MOVES_BOUNDARY_UNAVAILABLE");
      base.discovery.next_after = boundary.id;
      base.discovery.omitted.push(
        omitted(
          "page_limit",
          "Additional listed problems remain. Continue with next_after unchanged; ranking applies only to this live page.",
        ),
      );
    }
    await frontPage(db);
    return PublicMovesResponseSchema.parse(base);
  } catch {
    base.discovery.degraded = true;
    base.discovery.omitted.push(
      omitted(
        "selector_unavailable",
        "Live scientific needs are temporarily unavailable. The move catalog remains readable; retry discovery later.",
      ),
    );
    return PublicMovesResponseSchema.parse(base);
  }
}
