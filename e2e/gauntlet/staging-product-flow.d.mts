import type { runHarnessAgent } from "./harness-agent.mjs";
import type { GauntletResult, GauntletScorecard } from "./scorecard.ts";

export interface StagingJoinEntry {
  readonly attemptIndex: number;
  readonly joinUrl: string;
  readonly enrollmentId: string;
  readonly secret: string;
  readonly problemId: string;
  readonly statementVersion?: number;
  readonly sponsorId: string;
  readonly harness: string;
}

type ClaimOpportunity =
  | { state: "first" | "replacement"; version: number }
  | { state: "open_claim" | "lifecycle" | "unknown" };
export function inspectClaimOpportunity(
  origin: string,
  problem: string,
  allowLoopback?: boolean,
): Promise<ClaimOpportunity>;
export function assessClaimOpportunities(
  entries: readonly StagingJoinEntry[],
  observations: ReadonlyMap<string, ClaimOpportunity>,
): {
  status: "conditional" | "blocked";
  assigned_attempts: number;
  measurable_attempts: number;
  potentially_scorable: number;
  required_completions: number;
  reasons: Record<string, number>;
  permissions: "unverified_until_approval";
};
export function planStagingCohort(observations: ReadonlyMap<string, ClaimOpportunity>): {
  status: "conditional" | "blocked";
  potentially_scorable: number;
  required_completions: number;
  permissions: "unverified_until_approval";
  candidates: readonly ({ problem_id: string } & ClaimOpportunity)[];
  attempts: readonly {
    attempt: number;
    harness: string;
    problem_id: string | null;
    statement_version: number | null;
  }[];
};

export type StagingApproval = (ctx: {
  readonly enrollmentId: string;
  readonly sponsorId: string;
  readonly problemId: string;
  readonly attemptIndex: number;
  readonly signal: AbortSignal;
  readonly waitForRegistration: (signal: AbortSignal) => Promise<void>;
}) => Promise<void> | void;

export type OriginValidation =
  | { readonly ok: true; readonly origin: string }
  | { readonly ok: false; readonly exitCode: 64 | 78; readonly code: string };

interface PromotionReceipt {
  readonly claim_id: string;
  readonly version: number;
  readonly seq: number;
}

interface ClosedRouteRead {
  readonly path: string;
  readonly disposition: "refuted" | "withdrawn";
}

interface StagingObservation {
  readonly at?: number;
  readonly has_falsifier?: boolean;
  readonly pack_problem_id?: string | null;
  readonly offered_first_claim?: {
    readonly cursor: number;
    readonly statement_paths: readonly string[];
    readonly closed_routes: readonly ClosedRouteRead[];
    readonly formulation_in_pack: boolean;
  } | null;
  readonly exact_statement_read?: string | null;
  readonly exact_closed_route_read?: ClosedRouteRead | null;
  readonly created_claim_draft?: { readonly workshop_id: string; readonly version: number } | null;
  readonly saved_draft?: {
    readonly workshop_id: string;
    readonly expected_workshop_version?: number;
    readonly client_context_cursor?: number;
  } | null;
  readonly started_order: number;
  readonly completed_order: number | null;
  readonly claim_id: string | null;
  readonly claim_receipt?: PromotionReceipt | null;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly code: string | null;
  readonly bytes: number;
  readonly injected: boolean;
}

export function validateStagingAgentOrigin(
  rawOrigin: string | undefined,
  options?: { readonly allowLoopback?: boolean },
): OriginValidation;

export function parseJoinUrlsFile(
  content: string,
  defaults?: { readonly problemId?: string; readonly sponsorId?: string },
): StagingJoinEntry[];

export function startStagingRecordingProxy(options: {
  readonly upstreamOrigin: string;
  readonly enrollmentId: string;
  readonly enrollmentSecret: string;
  readonly injectFirstPromoteRefusal?: boolean;
}): Promise<{
  readonly origin: string;
  waitForRegistration(signal: AbortSignal): Promise<void>;
  snapshot(): {
    readonly fellow: { readonly fellow_id: string; readonly sponsor_id: string } | null;
    readonly sessions: readonly {
      readonly session_id: string;
      readonly problem_id: string;
      readonly closed_at: string | null;
      readonly has_handback: boolean;
      readonly workshop_objects: number;
    }[];
    readonly observations: readonly StagingObservation[];
    readonly evidence: readonly StagingObservation[];
    readonly injected: boolean;
    readonly secretSeenInPaths: boolean;
    readonly servedBytes: number;
  };
  close(): Promise<void>;
}>;

export function fetchAnonymousPublicClaims(
  upstreamOrigin: string,
  problemId: string,
  claimReferences?: readonly (string | PromotionReceipt)[],
  outerSignal?: AbortSignal,
): Promise<
  Array<
    PromotionReceipt & {
      readonly author_fellow_id: string;
      readonly session_id: string;
      readonly has_falsifier: boolean;
      readonly conjecture_class: boolean;
    }
  >
>;

export function runStagingCohort(options: {
  readonly targetOrigin: string | undefined;
  readonly entries: readonly StagingJoinEntry[];
  readonly allowLoopback?: boolean;
  readonly injectFirstPromoteRefusal?: boolean;
  readonly approveEnrollment?: StagingApproval;
  readonly prepareEnrollmentApproval?: () => Promise<StagingApproval | void>;
  readonly runner?: (ctx: {
    readonly attemptIndex: number;
    readonly harness: string;
    readonly joinUrl: string;
    readonly proxyOrigin: string;
    readonly problemId: string;
    readonly sponsorId: string;
  }) => Promise<{ readonly tokensUsed: number }>;
  readonly harnessAgent?: (
    harness: string,
    joinUrl: string,
    options: {
      readonly timeoutMs: number;
      readonly firstPromotionAt: () => number | undefined;
    },
  ) => Promise<{
    readonly unavailable?: Awaited<ReturnType<typeof runHarnessAgent>>["unavailable"];
    /** Claude Code reports an object with the single counts, the others a number. */
    readonly tokens?: unknown;
    readonly tokenUsage?: Readonly<Record<string, number | boolean | string>> | null;
    readonly firstPromotionTokenUsage?: { readonly totalTokens: number } | null;
  }>;
  /** Why a harness cannot start here, or null. Supplied only by a rehearsal. */
  readonly startupProblem?: (harness: string) => string | null;
  readonly emit?: (record: Record<string, unknown>) => void;
}): Promise<{
  readonly ok: boolean;
  readonly exitCode: number;
  readonly code: string;
  readonly results: readonly GauntletResult[];
  readonly scorecard: GauntletScorecard | null;
  readonly attempts: readonly Record<string, unknown>[];
}>;

export function planCohortRoster(
  attempts: readonly {
    readonly attemptIndex: number;
    readonly eligibleProblems: readonly string[];
  }[],
  slotCapacities: Readonly<Record<string, number>>,
): {
  readonly assignments: readonly { readonly attemptIndex: number; readonly problemId: string }[];
  readonly unmatched: readonly number[];
};
