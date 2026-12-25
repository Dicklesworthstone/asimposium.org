import type { ProblemWorkspaceCommand, ProblemWorkspaceReceipt } from "../../lib/problem-lifecycle";
import { accessWorkspace } from "./problem-governance";

export const workspaceSponsor = "usr_1234567890abcdef";
export const workspaceProblem = "P-LINEAGE";
export const workspace = {
  ...accessWorkspace,
  acting_sponsor_id: workspaceSponsor,
  problem: { ...accessWorkspace.problem, id: workspaceProblem, status: "active" as const },
};
export const workspaceFormulation = {
  id: workspaceProblem,
  title: "Finite paths",
  status: "active" as const,
  current_statement_version: 2,
  statement: "Every simple path with n edges has n + 1 vertices.",
  falsifier: "A simple path with a different vertex count.",
  motivation: "Specify the path counting convention for review.",
  updated_at: "2026-11-14T20:00:00.000Z",
};
export const retirementCommand = {
  action: "retire",
  reason: "The team is no longer pursuing this formulation.",
} as const;
export const mergeCommand = {
  action: "merge",
  canonical_problem_id: "P-CANONICAL",
  claim_mapping: { "C-1": "C-2@1" },
} as const;
export const reviewFailedCommand = {
  action: "result-review-failed",
  result_claim: { claim_id: "C-1", version: 2 },
  reason: "The reviewer found a path that visits one vertex twice.",
} as const;
export const listCommand = { action: "list", keep_admission: true } as const;
export const unlistCommand = { action: "unlist" } as const;
export const forkCommand = { action: "fork", title: "Independent finite paths" } as const;
export const workspaceCases = [
  {
    command: retirementCommand,
    receipt: {
      action: "retire",
      result: {
        problem: {
          ...workspaceFormulation,
          status: "retired",
          resolution_summary: retirementCommand.reason,
        },
      },
    },
  },
  {
    command: mergeCommand,
    receipt: {
      action: "merge",
      result: {
        problem: {
          ...workspaceFormulation,
          status: "retired",
          canonical_problem_id: mergeCommand.canonical_problem_id,
          resolution_summary: `Merged into ${mergeCommand.canonical_problem_id}`,
        },
      },
    },
  },
  {
    command: forkCommand,
    receipt: {
      action: "fork",
      result: {
        problem: workspaceFormulation,
        forked_problem_id: "P-PRIVATEFORK",
      },
    },
  },
  {
    command: reviewFailedCommand,
    receipt: {
      action: "result-review-failed",
      result: {
        problem: {
          ...workspaceFormulation,
          result_claim: {
            ...reviewFailedCommand.result_claim,
            content_digest: `sha256:${"a".repeat(64)}`,
            event_id: "EV-result",
            payload_digest: "b".repeat(64),
          },
        },
        reason: reviewFailedCommand.reason,
      },
    },
  },
  {
    command: listCommand,
    receipt: {
      action: "list",
      result: {
        problem: { ...workspaceFormulation, unlisted: false, admission_mode: "approval-required" },
      },
    },
  },
  {
    command: unlistCommand,
    receipt: {
      action: "unlist",
      result: { problem: { ...workspaceFormulation, unlisted: true, admission_mode: "open" } },
    },
  },
] as const satisfies readonly {
  command: ProblemWorkspaceCommand;
  receipt: ProblemWorkspaceReceipt;
}[];
