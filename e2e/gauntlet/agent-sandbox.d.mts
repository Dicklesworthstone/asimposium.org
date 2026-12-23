/** Types for agent-sandbox.mjs (the runner is plain Node ESM; tests are TypeScript). */
export type SandboxUnavailable = "auth" | "privacy-prerequisite" | "binary-unavailable";

/** A program behind its boundary. */
export interface SandboxLaunch {
  readonly unavailable?: undefined;
  readonly binary: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** The line on stderr that says that the boundary stands. */
  readonly entered?: string;
  /** Written to descriptor 3 of the program. */
  readonly login?: string | null;
}

export const BWRAP: string;
export const SCRATCH: string;
export const SANDBOX_ENTERED: string;
export const NAMESPACE: readonly string[];
export const SYSTEM_FILES: readonly string[];
export const START: string;
export function scratchSpace(folders: readonly string[]): string[];

export function agentSandboxLaunch(
  harness: "claude-code" | "codex",
  argv: readonly string[],
  source?: Readonly<NodeJS.ProcessEnv>,
  /** How long the login has to last. */
  needsMs?: number,
): { readonly unavailable: SandboxUnavailable } | SandboxLaunch;

export function agentSandboxStartupProblem(
  harness: "claude-code" | "codex",
  source?: Readonly<NodeJS.ProcessEnv>,
  needsMs?: number,
): SandboxUnavailable | null;
