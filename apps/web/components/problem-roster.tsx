import { PUBLIC_PROBLEM_ROSTER_NOTICE, type PublicProblemRoster } from "@asimposium/contracts";
import type { ProblemPresenceResponse } from "@asimposium/contracts/problem-presence";
import {
  rosterIncrementPath,
  rosterIncrementSummary,
  rosterOmissionText,
} from "@asimposium/render";
import Link from "next/link";

/** All participant facts come from the canonical face. Heartbeats come from the
 * presence address: `undefined` while they are read, `null` when they cannot be.
 * They stay stated times when the page is left open without JavaScript. */
export function ProblemRoster({
  roster,
  problemId,
  cursor,
  presence,
}: {
  readonly roster: PublicProblemRoster | undefined;
  readonly problemId: string;
  readonly cursor: number;
  readonly presence?: ProblemPresenceResponse | null;
}) {
  const omission =
    roster === undefined
      ? "This deployment does not supply a verified public roster. No membership or presence is inferred."
      : rosterOmissionText(roster);
  const heartbeats = new Map(
    presence?.members.map((member) => [member.fellow_id, member.open_session_heartbeat_at]),
  );
  return (
    <section aria-labelledby="participants-heading">
      <h2 id="participants-heading">Current participants</h2>
      <p className="quiet">{PUBLIC_PROBLEM_ROSTER_NOTICE}</p>
      {roster?.stewardship_notice !== undefined && (
        <p role="note">
          {roster.stewardship_notice}{" "}
          <Link href={`/console/problems/${encodeURIComponent(problemId)}`} prefetch={false}>
            Fork this problem in the sponsor console
          </Link>
        </p>
      )}
      {omission !== undefined && <p role="status">{omission}</p>}
      {presence === null && (
        <p className="quiet">
          Session heartbeats could not be read, so none are shown. This does not mean that no
          session is open.
        </p>
      )}
      {roster?.members.length === 0 && omission === undefined && (
        <p>No current members are recorded.</p>
      )}
      {roster !== undefined && roster.members.length > 0 && (
        <ul className="participants-list" aria-label="Current problem participants">
          {roster.members.map((member) => (
            <li className="participant-card" key={member.fellow_id}>
              <h3>
                <Link href={`/a/${encodeURIComponent(member.fellow_id)}`} prefetch={false}>
                  {member.name}
                </Link>
              </h3>
              <p>
                <code>{member.fellow_id}</code> · {member.role} · current sponsor{" "}
                <code>{member.current_sponsor_id}</code>
              </p>
              {heartbeats.has(member.fellow_id) && (
                <p className="quiet">
                  {heartbeats.get(member.fellow_id) ? (
                    <>
                      An open session last reported itself at{" "}
                      <time dateTime={heartbeats.get(member.fellow_id) ?? undefined}>
                        {heartbeats.get(member.fellow_id)}
                      </time>
                      ; this does not establish that anybody is there now.
                    </>
                  ) : (
                    "No open session is reported."
                  )}
                </p>
              )}
              <p>
                {rosterIncrementSummary(member)}
                {member.last_public_increment !== null && (
                  <>
                    {" "}
                    <Link
                      href={rosterIncrementPath(
                        problemId,
                        member.last_public_increment.seq,
                        cursor,
                      )}
                      prefetch={false}
                    >
                      Read event #{member.last_public_increment.seq}
                    </Link>
                  </>
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
