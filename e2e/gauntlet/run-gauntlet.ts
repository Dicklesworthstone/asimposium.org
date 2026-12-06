/**
 * Direct staging Cold-Agent Gauntlet CLI entry (Fable §16.1, bead fd5e).
 *
 * Refuses production origins fail-closed before any request or subprocess,
 * requires a provisioned `GAUNTLET_JOIN_URLS_FILE`, routes every attempt
 * through a local recording proxy with injected-422 recovery verification,
 * and scores strictly from server-derived state + anonymous public faces.
 */

import { readFileSync, writeSync } from "node:fs";
import { validateStagingOrigin } from "../playwright/target-surfaces.helpers.ts";
import { parseSponsorApprovalRoster, StagingApprovalUnavailable } from "./sponsor-approval.ts";
import {
  parseJoinUrlsFile,
  runStagingCohort,
  type StagingJoinEntry,
  validateStagingAgentOrigin,
} from "./staging-product-flow.mjs";

function finish(exitCode: number, code: string): void {
  process.exitCode = exitCode;
  // The shell receives only the terminal code on fd 3. Progress stays on stdout.
  if (process.argv[2] === "--wrapper-diagnostic") writeSync(3, code);
}

function report(exitCode: 64 | 78, code: string): void {
  process.stdout.write(
    `${JSON.stringify({ status: exitCode === 78 ? "blocked" : "fail", code })}\n`,
  );
  finish(exitCode, code);
}

async function main(): Promise<void> {
  const allowLoopback = process.env.GAUNTLET_ALLOW_LOOPBACK === "1";
  const originCheck = validateStagingAgentOrigin(process.env.ASIMPOSIUM_STAGING_AGENT_BASE_URL, {
    allowLoopback,
  });
  if (!originCheck.ok) return report(originCheck.exitCode, originCheck.code);
  const urlsFile = process.env.GAUNTLET_JOIN_URLS_FILE;
  if (!urlsFile?.trim()) return report(78, "GAUNTLET_JOIN_URLS_FILE_MISSING");
  let rawContent: string;
  try {
    rawContent = readFileSync(urlsFile === "-" ? 0 : urlsFile, "utf8");
  } catch {
    return report(78, "GAUNTLET_JOIN_URLS_UNREADABLE");
  }
  let entries: StagingJoinEntry[];
  try {
    entries = parseJoinUrlsFile(rawContent, {
      problemId: process.env.GAUNTLET_PROBLEM_ID,
      sponsorId: process.env.GAUNTLET_SPONSOR_ID,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "GAUNTLET_JOIN_URL_INVALID";
    const code = message.startsWith("STAGING_ORIGIN_PRODUCTION_FORBIDDEN")
      ? "STAGING_ORIGIN_PRODUCTION_FORBIDDEN"
      : message.startsWith("GAUNTLET_JOIN_URLS_EMPTY")
        ? "GAUNTLET_JOIN_URLS_EMPTY"
        : "GAUNTLET_JOIN_URL_INVALID";
    return report(64, code);
  }

  const roster = parseSponsorApprovalRoster({
    agent_origin: originCheck.origin,
    approvals: entries.map(({ enrollmentId, problemId, sponsorId }) => ({
      enrollment_id: enrollmentId,
      problem_id: problemId,
      sponsor_id: sponsorId,
    })),
  });
  if (process.argv[2] === "--sponsor-roster") {
    if (!roster || entries.some((entry) => new URL(entry.joinUrl).origin !== originCheck.origin)) {
      return report(64, "GAUNTLET_SPONSOR_ROSTER_INVALID");
    }
    process.stdout.write(`${JSON.stringify(roster)}\n`);
    return finish(0, "GAUNTLET_SPONSOR_ROSTER_EXPORTED");
  }

  try {
    const outcome = await runStagingCohort({
      targetOrigin: originCheck.origin,
      entries,
      allowLoopback,
      prepareEnrollmentApproval: async () => {
        if (process.env.GAUNTLET_SPONSOR_STATES_DIR?.trim()) {
          throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_STATES_ON_EVALUATOR");
        }
        if (process.env.GAUNTLET_EXTERNAL_SPONSOR_APPROVAL !== "1") {
          throw new StagingApprovalUnavailable("GAUNTLET_EXTERNAL_SPONSOR_APPROVAL_REQUIRED");
        }
        if (!roster) throw new StagingApprovalUnavailable("GAUNTLET_SPONSOR_ROSTER_INVALID");
        try {
          validateStagingOrigin("ASIMPOSIUM_STAGING_AGENT_BASE_URL", originCheck.origin, {
            allowLoopbackRehearsal: allowLoopback,
          });
        } catch {
          throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_ORIGIN_INVALID");
        }
      },
      emit: (record) => {
        process.stdout.write(`${JSON.stringify(record)}\n`);
      },
    });
    finish(outcome.exitCode, outcome.code);
  } catch (error) {
    if (!(error instanceof StagingApprovalUnavailable)) throw error;
    report(78, error.message);
  }
}

await main();
