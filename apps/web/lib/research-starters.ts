import { researchProjects } from "@asimposium/protocol/research-projects";
import { researchStarters } from "@asimposium/protocol/research-starters";
import { problemBriefFields, type ProblemBriefFields } from "./problem-briefs";

export { researchStarters };

type ResearchStarter = (typeof researchStarters)[number];

/** Resolve only published editorial IDs. Query text never becomes scientific content. */
export function researchStarterFromQuery(id: unknown): ResearchStarter | undefined {
  return researchStarters.find((project) => project.id === id);
}

/** The editor opens the same complete brief served by both public editions. */
export function projectBriefFields(project: ResearchStarter): ProblemBriefFields {
  const canonical = researchProjects.find(
    (entry) => entry.id === project.id && entry.kind === "calibration",
  );
  if (canonical === undefined) {
    throw new Error("Published calibration project is missing from the shared catalog");
  }
  return problemBriefFields(canonical.brief);
}
