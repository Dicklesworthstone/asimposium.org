import {
  RESEARCH_PROJECTS_SCHEMA_ID,
  type ResearchProject,
  ResearchProjectsResponseSchema,
} from "@asimposium/contracts/research-projects";
import { openProblemStarters } from "./open-problem-starters.ts";
import { researchStarters, sponsorDraftPath } from "./research-starters.ts";

export type { ResearchProject } from "@asimposium/contracts/research-projects";
export { findOpenProblemStarter, openProblemStarters } from "./open-problem-starters.ts";

export const researchProjectsIntroduction =
  "These are editorial research briefs available for sponsorship, not admitted ledger problems. Opening a private brief does not save, assign or publish it.";

/** Human and agent faces consume this one validated projection in the same
 * order. The two existing editor query forms retain their exact handoffs. */
const projects = [
  ...openProblemStarters.map((project) => ({
    ...project,
    kind: "open_problem" as const,
    title: project.brief.title,
    statement: project.brief.statement,
    falsifier: project.brief.falsifier,
    outOfScope: project.brief.out_of_scope,
    evidence: project.brief.success_criteria,
    sponsor_draft_path: "/console?starter=" + encodeURIComponent(project.id) + "#problems-title",
  })),
  ...researchStarters.map((project) => ({
    ...project,
    kind: "calibration" as const,
    sources: [project.source],
    brief: {
      title: project.title,
      statement: project.statement,
      falsifier: project.falsifier,
      motivation:
        project.summary + "\n\nSource: " + project.source.label + " — " + project.source.href,
      scope: project.firstRun,
      out_of_scope: project.outOfScope,
      success_criteria: project.evidence,
      areas: [project.area],
    },
    sponsor_draft_path: sponsorDraftPath(project.id),
  })),
];

export const researchProjectsCatalog = ResearchProjectsResponseSchema.parse({
  schema: RESEARCH_PROJECTS_SCHEMA_ID,
  kind: "research_briefs",
  description: researchProjectsIntroduction,
  count: projects.length,
  omitted: [],
  projects,
});

export const researchProjects: readonly ResearchProject[] = researchProjectsCatalog.projects;
