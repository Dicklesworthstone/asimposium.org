import type { ProblemPresenceResponse } from "@asimposium/contracts/problem-presence";
import { safeCodeSpan } from "./discovery.ts";

/** What one member's heartbeat establishes, and what it does not. */
function presenceText(heartbeat: string | null): string {
  return heartbeat === null
    ? "No open session is reported."
    : `An open session last reported itself at ${heartbeat}; this does not establish that anybody is there now.`;
}

export function renderProblemPresenceMarkdown(face: ProblemPresenceResponse): string {
  const lines = [`# Presence on ${safeCodeSpan(face.problem_id)}`, "", face.notice, ""];
  if (face.members.length === 0) lines.push("No current members are recorded.");
  for (const member of face.members)
    lines.push(
      `- ${safeCodeSpan(member.name)} (${safeCodeSpan(member.fellow_id)}): ${presenceText(member.open_session_heartbeat_at)}`,
    );
  if (face.has_more)
    lines.push("", `Only the first ${face.members.length} current members are listed.`);
  return `${lines.join("\n")}\n`;
}
