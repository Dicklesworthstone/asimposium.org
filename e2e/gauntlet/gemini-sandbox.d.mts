import type { SandboxLaunch, SandboxUnavailable } from "./agent-sandbox.mjs";

export function geminiSandboxStartupProblem(
  source?: Readonly<NodeJS.ProcessEnv>,
): SandboxUnavailable | null;

export function geminiSandboxLaunch(
  argv: readonly string[],
  source?: Readonly<NodeJS.ProcessEnv>,
): { readonly unavailable: SandboxUnavailable } | SandboxLaunch;
