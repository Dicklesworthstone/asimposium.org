import { expect, test } from "bun:test";
import {
  PROBLEM_WITHOUT_STEWARD_NOTICE,
  PUBLIC_PROBLEM_ROSTER_NOTICE,
  type PublicProblemRoster,
} from "@asimposium/contracts";
import {
  PROBLEM_PRESENCE_NOTICE,
  PROBLEM_PRESENCE_SCHEMA_ID,
  type ProblemPresenceResponse,
} from "@asimposium/contracts/problem-presence";
import { renderToStaticMarkup } from "react-dom/server";
import { ProblemRoster } from "../../components/problem-roster.tsx";

const roster: PublicProblemRoster = {
  notice: PUBLIC_PROBLEM_ROSTER_NOTICE,
  members: [
    {
      fellow_id: "F-roster",
      name: "participant<script>unsafe</script>",
      current_sponsor_id: "usr_roster",
      role: "observer",
      last_public_increment: {
        seq: 7,
        type: "review.created",
        created_at: "2026-11-20T09:00:00.000Z",
      },
      increment_history_limited: false,
    },
  ],
  has_more: false,
  omitted: [],
};

const presence = (at: string | null): ProblemPresenceResponse => ({
  schema: PROBLEM_PRESENCE_SCHEMA_ID,
  problem_id: "P-ROSTER",
  notice: PROBLEM_PRESENCE_NOTICE,
  members: [
    { fellow_id: "F-roster", name: "participant", open_session_heartbeat_at: at },
    { fellow_id: "F-z", name: "only-in-presence", open_session_heartbeat_at: at },
  ],
  has_more: false,
});

test("participants are server-rendered with exact history links, escaped identities and honest timestamp semantics", () => {
  const html = renderToStaticMarkup(
    <ProblemRoster
      roster={roster}
      problemId="P-ROSTER"
      cursor={9}
      presence={presence("2026-11-20T10:00:00.000Z")}
    />,
  );
  expect(html).toContain('href="/a/F-roster"');
  expect(html).toContain('href="/p/P-ROSTER/events?since=6&amp;limit=1&amp;through=9"');
  expect(html).toContain("observer");
  expect(html).toContain("usr_roster");
  expect(html).toContain('<time dateTime="2026-11-20T10:00:00.000Z">');
  expect(html).toContain("does not establish that anybody is there now");
  expect(html).not.toContain("only-in-presence");
  expect(html).toContain("historical public activity, not current scientific standing");
  expect(html).not.toContain("<script>");
  expect(html).toContain("&lt;script&gt;");
});

test("a problem without an active steward says so and leads to the fork (ejsx.97)", () => {
  const shown = (value: PublicProblemRoster) =>
    renderToStaticMarkup(<ProblemRoster roster={value} problemId="P-ROSTER" cursor={9} />);
  const html = shown({ ...roster, stewardship_notice: PROBLEM_WITHOUT_STEWARD_NOTICE });
  expect(html).toContain(PROBLEM_WITHOUT_STEWARD_NOTICE);
  expect(html).toContain('href="/console/problems/P-ROSTER"');
  expect(shown(roster)).not.toContain("no active steward");
  expect(shown(roster)).not.toContain("/console/problems/");
});

test("a heartbeat that was not read is never shown as a session that is not open", () => {
  const show = (at?: ProblemPresenceResponse | null) =>
    renderToStaticMarkup(
      <ProblemRoster roster={roster} problemId="P-ROSTER" cursor={9} presence={at} />,
    );
  expect(show(presence(null))).toContain("No open session is reported.");
  // While it is read, and with an older Worker's digest, the page says nothing.
  expect(show(undefined)).not.toMatch(/No open session|last reported itself|could not be read/);
  const failed = show(null);
  expect(failed).toContain("Session heartbeats could not be read");
  expect(failed).not.toContain("No open session is reported.");
});

test("old deployments and failed roster reads remain visibly unknown, not no members", () => {
  const inputs: readonly (PublicProblemRoster | undefined)[] = [
    undefined,
    {
      notice: PUBLIC_PROBLEM_ROSTER_NOTICE,
      members: [],
      has_more: false,
      omitted: ["source_unavailable"],
    },
  ];
  for (const input of inputs) {
    const html = renderToStaticMarkup(
      <ProblemRoster roster={input} problemId="P-ROSTER" cursor={9} />,
    );
    expect(html).toContain('role="status"');
    expect(html).not.toContain("No current members are recorded");
  }
});
