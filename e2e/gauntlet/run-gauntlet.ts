/**
 * Direct staging Cold-Agent Gauntlet CLI entry (Fable §16.1, bead fd5e).
 *
 * Refuses production origins fail-closed before any request or subprocess,
 * requires a provisioned `GAUNTLET_JOIN_URLS_FILE`, routes every attempt
 * through a local recording proxy with injected-422 recovery verification,
 * and scores strictly from server-derived state + anonymous public faces.
 */

import { readFileSync, writeSync } from "node:fs";
import { StagingApprovalUnavailable, startStagingSponsorApproval } from "./sponsor-approval.ts";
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

const allowLoopback = process.env.GAUNTLET_ALLOW_LOOPBACK === "1";
const originCheck = validateStagingAgentOrigin(process.env.ASIMPOSIUM_STAGING_AGENT_BASE_URL, {
  allowLoopback,
});
if (!originCheck.ok) {
  process.stdout.write(
    `${JSON.stringify({
      status: originCheck.exitCode === 78 ? "blocked" : "fail",
      code: originCheck.code,
    })}\n`,
  );
  finish(originCheck.exitCode, originCheck.code);
} else {
  const urlsFile = process.env.GAUNTLET_JOIN_URLS_FILE;
  if (urlsFile === undefined || urlsFile.trim() === "") {
    process.stdout.write(
      `${JSON.stringify({ status: "blocked", code: "GAUNTLET_JOIN_URLS_FILE_MISSING" })}\n`,
    );
    finish(78, "GAUNTLET_JOIN_URLS_FILE_MISSING");
  } else {
    let rawContent: string | undefined;
    try {
      rawContent = readFileSync(urlsFile, "utf8");
    } catch {
      process.stdout.write(
        `${JSON.stringify({ status: "blocked", code: "GAUNTLET_JOIN_URLS_UNREADABLE" })}\n`,
      );
      finish(78, "GAUNTLET_JOIN_URLS_UNREADABLE");
    }
    if (rawContent !== undefined) {
      let entries: StagingJoinEntry[] | undefined;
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
        process.stdout.write(`${JSON.stringify({ status: "fail", code })}\n`);
        finish(64, code);
      }
      if (entries !== undefined) {
        const cohort = entries;
        let sponsors: Awaited<ReturnType<typeof startStagingSponsorApproval>> | undefined;
        try {
          const outcome = await runStagingCohort({
            targetOrigin: originCheck.origin,
            entries: cohort,
            allowLoopback,
            prepareEnrollmentApproval: async () => {
              sponsors = await startStagingSponsorApproval({
                agoraOrigin: process.env.ASIMPOSIUM_STAGING_AGORA_BASE_URL,
                agentOrigin: originCheck.origin,
                statesDirectory: process.env.GAUNTLET_SPONSOR_STATES_DIR,
                sponsorIds: cohort.map((entry) => entry.sponsorId),
                allowLoopback,
              });
              return sponsors.approveEnrollment;
            },
            emit: (record) => {
              process.stdout.write(`${JSON.stringify(record)}\n`);
            },
          });
          finish(outcome.exitCode, outcome.code);
        } catch (error) {
          if (!(error instanceof StagingApprovalUnavailable)) throw error;
          process.stdout.write(`${JSON.stringify({ status: "blocked", code: error.message })}\n`);
          finish(78, error.message);
        } finally {
          await sponsors?.close();
        }
      }
    }
  }
}
