/** Types for harness-agent.mjs (the runner is plain Node ESM; tests are TypeScript). */
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import type { JoinHarnessProfile } from "../../packages/protocol/src/join-paste.ts";
import type { SandboxLaunch, SandboxUnavailable } from "./agent-sandbox.mjs";
import type { ClaudeCodeTokenUsage, ClaudePromotionTokenUsage } from "./token-accounting.ts";
import type { CodexExecTokenUsage, CodexPromotionTokenUsage } from "./token-accounting-codex.ts";

export type HarnessSpawnProcess = (
  binary: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams;

export interface HarnessSpec {
  readonly binary: string;
  /** The paste block that the console offers for this harness. */
  readonly pasteProfile: JoinHarnessProfile;
  argv(prompt: string): string[];
  tokens(stdout: string): unknown;
  unavailable(stdout: string, stderr: string): "usage-limit" | "auth" | null;
  /** Inspect structured CLI start errors even if the process exits zero. */
  readonly reportsStartFailureOnSuccess?: boolean;
  readonly privacyUnavailable?: boolean;
}

export declare const HARNESSES: Readonly<
  Record<"claude-code" | "codex" | "gemini" | "grok", HarnessSpec>
>;

export declare function classifyUnavailable(text: string): "usage-limit" | "auth" | null;

export declare function sponsorPasteBlock(harness: string, joinUrl: string): string;

export declare function retainedRouteTemplate(path: string): string;

export declare function harnessUsageDetails(
  harness: string,
  stdout: string,
): Record<string, number | boolean | string> | null;

export declare function startCodexUsageCollector(): Promise<{
  readonly argv: readonly string[];
  usage(
    whole: CodexExecTokenUsage | null,
    firstPromotionAt: number | undefined,
  ): CodexPromotionTokenUsage | null;
  close(): Promise<void>;
}>;

export declare function startClaudeUsageCollector(): Promise<{
  readonly env: Readonly<Record<string, string>>;
  usage(
    whole: ClaudeCodeTokenUsage | null,
    firstPromotionAt: number | undefined,
  ): ClaudePromotionTokenUsage | null;
  close(): Promise<void>;
}>;

export declare function supportsFirstPromotionAccounting(harness: string): boolean;

export declare function harnessStartupProblem(harness: string): SandboxUnavailable | null;

export declare function runHarnessAgent(
  harness: string,
  joinUrl: string,
  options?: {
    timeoutMs?: number;
    /** The environment that names the program and its login. The agent does not get it. */
    source?: Readonly<Record<string, string | undefined>>;
    launchProgram?: (
      harness: string,
      argv: string[],
      source: Readonly<Record<string, string | undefined>>,
      needsMs: number,
    ) => { readonly unavailable: SandboxUnavailable } | SandboxLaunch;
    spawnProcess?: HarnessSpawnProcess;
    firstPromotionAt?: () => number | undefined | Promise<number | undefined>;
  },
): Promise<{
  readonly harness: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly transcriptSha256: string;
  readonly transcriptBytes: number;
  readonly transcriptTruncated: boolean;
  readonly tokens: unknown;
  readonly tokenUsage: Record<string, number | boolean | string> | null;
  readonly firstPromotionTokenUsage?: CodexPromotionTokenUsage | ClaudePromotionTokenUsage | null;
  readonly stdinWriteFailed: boolean;
  readonly unavailable: "usage-limit" | SandboxUnavailable | null;
  readonly stderrSha256: string;
  readonly stderrBytes: number;
}>;
