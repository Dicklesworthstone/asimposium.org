import { researchStarters } from "@asimposium/protocol/research-starters";
import type { ProblemBriefFields } from "./problem-briefs";

export { researchStarters };

type ResearchStarter = (typeof researchStarters)[number];

/** Resolve only published editorial IDs. Query text never becomes scientific content. */
export function researchStarterFromQuery(id: unknown): ResearchStarter | undefined {
  return researchStarters.find((project) => project.id === id);
}

export function projectBriefFields(project: ResearchStarter): ProblemBriefFields {
  return {
    title: project.title,
    statement: project.statement,
    falsifier: project.falsifier,
    motivation: `${project.summary}\n\nSource: ${project.source.label} — ${project.source.href}`,
    scope: project.firstRun,
    outOfScope: project.outOfScope,
    successCriteria: project.evidence,
    areas: project.area,
    assignedFellowId: "",
  };
}
