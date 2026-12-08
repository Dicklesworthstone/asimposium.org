import {
  type FellowLifecycleStatus,
  getMoveTemplate,
  type HelloAssignment,
  type NextMoveCandidate,
  type ProblemAdmissionMode,
  type ProblemRole,
  type SessionIntent,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { loadReviewQueue } from "../discovery/review-queue-service.ts";
import { authorizeFellowWrite, type FellowCredentialBinding } from "../enrollment/service.ts";
import { loadLiveHypotheses } from "../ledger/hypotheses-service.ts";
import { getRemainingBudget } from "../sessions/quota.ts";
import { selectBackToObjectMove } from "./back-to-object-moves.ts";
import { selectNormalizeConflictMove } from "./conflict-moves.ts";
import { selectRecordDeadEndMove } from "./dead-end-moves.ts";
import { selectDiscriminateMove } from "./discriminate-moves.ts";
import { selectCollapseDuplicateMove } from "./duplicate-moves.ts";
import { selectFormalizeMove } from "./formalize-moves.ts";
import { loadFormalizationFrictionMove } from "./friction-moves-service.ts";
import { loadProofGapMove } from "./gap-moves-service.ts";
import { selectIdleCloseMove } from "./idle-close-moves.ts";
import { selectKillOrStandMove } from "./kill-moves.ts";
import { loadReplacementClaimMove } from "./ledger-moves.ts";
import { LedgerMovesProvider } from "./live-provider.ts";
import { filterMovesByPermissions } from "./move-permissions.ts";
import { selectReanchorMove } from "./reanchor-moves.ts";
import { loadRefutationFollowupMoves } from "./refutation-followup-moves.ts";
import { loadDeadEndRetryMove } from "./retry-moves-service.ts";
import { selectSharpenStatementMove } from "./sharpen-moves.ts";
import { selectSynthesizeMove } from "./synthesize-moves.ts";

export { filterMovesByPermissions, PROMOTION_MOVE_KINDS } from "./move-permissions.ts";

export interface ProblemMovesRequest {
  readonly problemId: string;
  readonly fellowId: string;
  readonly sponsorPromotionRateLimit?: string | number;
  readonly role: ProblemRole | "none";
  readonly effectivePermissions: Record<string, boolean>;
  readonly db?: D1Database;
  /** Server-authenticated binding, never request JSON. */
  readonly credential?: FellowCredentialBinding;
  /** A server-captured pack cut. Selection must fail closed if its head moves. */
  readonly capturedCursor?: number;
  /** Server-observed public-write quota, never client-supplied authority. */
  readonly publicWritesLimited?: boolean;
  /** Purpose from an authenticated owned session, never a public-query override. */
  readonly sessionIntent?: SessionIntent;
}

export interface TriageMovesRequest {
  readonly fellowId: string;
  readonly sponsorPromotionRateLimit?: string | number;
  readonly assignments: readonly HelloAssignment[];
  readonly db?: D1Database;
  readonly credential?: FellowCredentialBinding;
}

export interface ProblemMovesResult {
  readonly primaryMove: NextMoveCandidate | null;
  readonly alternatives: readonly NextMoveCandidate[];
  readonly degraded: boolean;
  readonly degradedReason?: string;
  readonly selectionBoundary?: string;
  /** Public cut used by the canonical selector; internal composition metadata. */
  readonly capturedCursor?: number;
  /** Membership read and rechecked with effectivePermissions by production.
   * The router's earlier role is only an input hint, not this policy snapshot. */
  readonly viewerRole?: ProblemRole | "none";
  /** Production's current central-policy snapshot replaces coarse UI hints. */
  readonly effectivePermissions?: Record<string, boolean>;
}

export interface TriageMovesResult {
  /** Exclusive ASCII problem ID boundary for the next live assignment page. */
  readonly nextAfter?: string;
  readonly move: NextMoveCandidate | null;
  readonly degraded: boolean;
  readonly degradedReason?: string;
  readonly selectionBoundary?: string;
}

export interface MegaCommandsMoveProvider {
  nextMoves(request: ProblemMovesRequest): Promise<ProblemMovesResult>;
  triageMove(request: TriageMovesRequest): Promise<TriageMovesResult>;
}

/** Coarse role hints for test providers. Production rechecks centralized
 * authorization with the authenticated grant, current membership and usage. */
export function computeViewerPermissions(input: {
  readonly fellowStatus: FellowLifecycleStatus;
  readonly role: ProblemRole | "none";
  readonly admissionMode?: ProblemAdmissionMode;
  readonly problemBinding?: string;
  readonly problemId: string;
}): Record<string, boolean> {
  const { fellowStatus, role, admissionMode = "open", problemBinding, problemId } = input;
  if (fellowStatus !== "active" || (problemBinding !== undefined && problemBinding !== problemId)) {
    return {
      read: true,
      session_open: false,
      workshop_push: false,
      promote: false,
      evidence: false,
      dead_end: false,
      review: false,
    };
  }
  const isMember = role !== "none";
  return {
    read: true,
    session_open: isMember || admissionMode === "open",
    workshop_push: isMember,
    promote: isMember && role !== "observer",
    evidence: isMember,
    dead_end: isMember,
    review: isMember,
  };
}

/** Deterministic ordering for contract fixtures only; production ranks the
 * canonical scientific needs, not the alphabetical spelling of move kinds. */
export function compareCandidates(a: NextMoveCandidate, b: NextMoveCandidate): number {
  const moveCmp = a.move.localeCompare(b.move);
  if (moveCmp !== 0) return moveCmp;
  const whyCmp = a.why.localeCompare(b.why);
  if (whyCmp !== 0) return whyCmp;
  return (a.refs[0] ?? "").localeCompare(b.refs[0] ?? "");
}

/** Real, bounded production selection. No fixture provider or alternate
 * scientific evaluator is reachable from request data. */
export class TruthfulProductionMovesProvider extends LedgerMovesProvider {
  constructor() {
    super({
      loadQueue: loadReviewQueue,
      readBudget: getRemainingBudget,
      templateFor: getMoveTemplate,
      refutationFollowups: loadRefutationFollowupMoves,
      authorize: authorizeFellowWrite,
      now: () => Date.now(),
      firstClaimTemplate: () => getMoveTemplate("state-claim"),
      replacementClaims: { load: loadReplacementClaimMove },
      gaps: { load: loadProofGapMove },
      retries: { load: loadDeadEndRetryMove },
      frictions: { load: loadFormalizationFrictionMove },
      hypotheses: {
        load: loadLiveHypotheses,
        template: () => getMoveTemplate("third-alternative"),
      },
      discriminate: { load: selectDiscriminateMove },
      killOrStand: { load: selectKillOrStandMove },
      formalize: { load: selectFormalizeMove },
      sharpen: { load: selectSharpenStatementMove },
      duplicates: { load: selectCollapseDuplicateMove },
      reanchor: { load: selectReanchorMove },
      conflicts: { load: selectNormalizeConflictMove },
      synthesize: { load: selectSynthesizeMove },
      backToObject: { load: selectBackToObjectMove },
      idleClose: { load: selectIdleCloseMove },
      deadEnds: { load: selectRecordDeadEndMove },
    });
  }
}

/** Contract fixture provider. Never the production default. */
export class ContractFixtureMovesProvider implements MegaCommandsMoveProvider {
  private readonly fixtures: {
    readonly problemMoves?: Record<string, readonly NextMoveCandidate[]>;
    readonly triageMoves?: Record<string, NextMoveCandidate | null>;
  };

  constructor(
    fixtures: {
      readonly problemMoves?: Record<string, readonly NextMoveCandidate[]>;
      readonly triageMoves?: Record<string, NextMoveCandidate | null>;
    } = {},
  ) {
    this.fixtures = fixtures;
  }

  async nextMoves(request: ProblemMovesRequest): Promise<ProblemMovesResult> {
    const rawCandidates = this.fixtures.problemMoves?.[request.problemId] ?? [];
    const filtered = filterMovesByPermissions(rawCandidates, request.effectivePermissions);
    const sorted = [...filtered].sort(compareCandidates);
    return {
      primaryMove: sorted[0] ?? null,
      alternatives: sorted.slice(1, 3),
      degraded: false,
      selectionBoundary: "contract-fixture-provider",
    };
  }

  async triageMove(request: TriageMovesRequest): Promise<TriageMovesResult> {
    const candidate = this.fixtures.triageMoves?.[request.fellowId] ?? null;
    if (candidate === null)
      return { move: null, degraded: false, selectionBoundary: "contract-fixture-provider" };
    const problemRef = candidate.refs.find((ref) => ref.startsWith("P-"));
    if (problemRef !== undefined) {
      const assignment = request.assignments.find((a) => a.problem_id === problemRef);
      if (
        assignment?.role === "observer" &&
        filterMovesByPermissions(
          [candidate],
          computeViewerPermissions({
            fellowStatus: "active",
            role: "observer",
            problemId: problemRef,
          }),
        ).length === 0
      ) {
        return {
          move: null,
          degraded: false,
          selectionBoundary: "contract-fixture-provider-permission-filtered",
        };
      }
    }
    return { move: candidate, degraded: false, selectionBoundary: "contract-fixture-provider" };
  }
}
