import { openProblemStarters } from "@asimposium/protocol/open-problem-starters";

export { openProblemStarters };

/** Select an editorial brief for the private sponsor editor. */
export function findOpenProblemStarter(value: string | readonly string[] | undefined) {
  return typeof value === "string"
    ? openProblemStarters.find((starter) => starter.id === value)
    : undefined;
}
