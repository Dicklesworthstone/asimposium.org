/** Types for state-verdict.mjs (the runner is plain Node ESM; tests are TypeScript). */
import type { PackResponse } from "../../packages/contracts/src/sessions.ts";

export declare const GAUNTLET_STAGES: readonly string[];
export declare function observedWorkingPack(path: string, body: unknown): PackResponse | undefined;
export declare function sentContextCursor(
  method: string,
  path: string,
  body: unknown,
): number | null;
export declare function deliveredPackOf(
  observation: Pick<GauntletObservation, "method" | "path" | "status" | "pack_session_id">,
  sessionId: string,
): boolean;

export interface GauntletObservation {
  readonly at?: number;
  readonly started_order?: number;
  readonly completed_order?: number | null;
  readonly claim_id?: string | null;
  readonly claim_receipt?: {
    readonly claim_id: string;
    readonly version: number;
    readonly seq: number;
  } | null;
  readonly has_falsifier?: boolean;
  readonly pack_problem_id?: string | null;
  readonly pack_session_id?: string | null;
  readonly pack_cursor?: number | null;
  readonly context_cursor?: number | null;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly code: string | null;
  readonly injected?: boolean;
}

export interface GauntletFacts {
  readonly fellow: { readonly fellow_id: string; readonly sponsor_id: string } | null;
  readonly sponsorId: string;
  readonly problemId: string;
  readonly sessions: readonly {
    readonly session_id: string;
    readonly problem_id: string;
    readonly closed_at: string | null;
    readonly has_handback: boolean;
    readonly workshop_objects: number;
  }[];
  readonly publicClaims: readonly {
    readonly claim_id?: string | null;
    readonly version?: number;
    readonly seq?: number;
    readonly author_fellow_id: string | null;
    readonly session_id: string | null;
    readonly has_falsifier: boolean;
    readonly conjecture_class: boolean;
  }[];
  readonly observations: readonly GauntletObservation[];
  readonly injected: boolean;
  readonly secretSeenInPaths: boolean;
}

export interface GauntletVerdict {
  readonly completed: boolean;
  readonly stageReached: string;
  readonly reached: readonly string[];
  readonly missing: readonly string[];
  readonly failures: readonly string[];
}

export declare function gauntletVerdict(facts: GauntletFacts): GauntletVerdict;
export declare function findQualifiedPromotion(
  facts: GauntletFacts,
): (GauntletObservation & { readonly at: number; readonly completed_order: number }) | undefined;
