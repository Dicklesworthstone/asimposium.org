import { readFileSync } from "node:fs";
import {
  parseSponsorApprovalRoster,
  StagingApprovalUnavailable,
  startStagingSponsorApproval,
} from "./sponsor-approval.ts";

const MAX_APPROVAL_WAIT_MS = 45 * 60_000;
const rosterPath = process.argv[2];
let rawRoster: unknown;
try {
  if (rosterPath) rawRoster = JSON.parse(readFileSync(rosterPath, "utf8"));
} catch {
  // The roster is untrusted input. Never echo it or its filename.
}
const roster = parseSponsorApprovalRoster(rawRoster);
if (!roster) {
  console.log(JSON.stringify({ status: "fail", code: "GAUNTLET_SPONSOR_ROSTER_INVALID" }));
  process.exitCode = 64;
} else {
  let sponsors: Awaited<ReturnType<typeof startStagingSponsorApproval>> | undefined;
  const { agent_origin, approvals } = roster;
  const stopping = new AbortController();
  const stop = () =>
    stopping.abort(new StagingApprovalUnavailable("GAUNTLET_SPONSOR_APPROVAL_STOPPED"));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    sponsors = await startStagingSponsorApproval({
      agentOrigin: agent_origin,
      agoraOrigin: process.env.ASIMPOSIUM_STAGING_AGORA_BASE_URL,
      statesDirectory: process.env.GAUNTLET_SPONSOR_STATES_DIR,
      sponsorIds: approvals.map((entry) => entry.sponsor_id),
      allowLoopback: process.env.GAUNTLET_ALLOW_LOOPBACK === "1",
      signal: stopping.signal,
    });
    await sponsors.approveRoster(
      approvals,
      AbortSignal.any([stopping.signal, AbortSignal.timeout(MAX_APPROVAL_WAIT_MS)]),
      () => console.log(JSON.stringify({ status: "waiting", approvals: approvals.length })),
    );
    console.log(JSON.stringify({ status: "approved", approvals: approvals.length }));
  } catch (error) {
    const code =
      error instanceof StagingApprovalUnavailable
        ? error.message
        : error instanceof Error && error.name === "TimeoutError"
          ? "GAUNTLET_STAGING_SPONSOR_APPROVAL_TIMED_OUT"
          : "GAUNTLET_STAGING_SPONSOR_APPROVAL_FAILED";
    console.log(JSON.stringify({ status: "blocked", code }));
    process.exitCode = 78;
  } finally {
    await sponsors?.close();
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}
