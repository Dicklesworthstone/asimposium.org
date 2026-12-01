import { z } from "zod";
import { ProblemStatementBoundariesSchema } from "./problem-boundaries.ts";
import { SaveProblemBriefRequestSchema } from "./problems.ts";

export const RESEARCH_PROJECTS_SCHEMA_ID =
  "https://a.asimposium.org/schemas/research-projects.v1.json";
export const RESEARCH_PROJECTS_LIMIT = 64;

export const ResearchProjectIdSchema = z
  .string()
  .min(1)
  .max(96)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$(?![\s\S])/);

const text = z.string().min(1).max(8192).regex(/\S/);
const source = z
  .object({
    href: z
      .string()
      .max(2048)
      .url()
      .refine((value) => {
        try {
          const url = new URL(value);
          return (
            url.protocol === "https:" &&
            url.username === "" &&
            url.password === "" &&
            !/\s/.test(value)
          );
        } catch {
          return false;
        }
      }, "Sources must be absolute HTTPS URLs without credentials or whitespace."),
    label: z.string().min(1).max(240).regex(/\S/),
  })
  .strict();

/** Editorial content can fill a new private editor; it carries no saved identity,
 * assignee, public standing or permission to publish. Reuse the write contract. */
export const ResearchProjectBriefSchema = z
  .object({
    title: SaveProblemBriefRequestSchema.shape.title,
    statement: SaveProblemBriefRequestSchema.shape.statement,
    falsifier: SaveProblemBriefRequestSchema.shape.falsifier,
    motivation: SaveProblemBriefRequestSchema.shape.motivation,
    ...ProblemStatementBoundariesSchema.shape,
    areas: SaveProblemBriefRequestSchema.shape.areas,
    famous_guardrail: SaveProblemBriefRequestSchema.shape.famous_guardrail,
  })
  .strict();

const projectFields = {
  id: ResearchProjectIdSchema,
  field: z.string().min(1).max(160).regex(/\S/),
  title: ResearchProjectBriefSchema.shape.title,
  summary: text,
  firstRun: text,
  statement: ResearchProjectBriefSchema.shape.statement,
  falsifier: ResearchProjectBriefSchema.shape.falsifier,
  outOfScope: ResearchProjectBriefSchema.shape.out_of_scope,
  evidence: ResearchProjectBriefSchema.shape.success_criteria,
  sources: z.array(source).min(1).max(8),
  brief: ResearchProjectBriefSchema,
  sponsor_draft_path: z
    .string()
    .max(160)
    .regex(/^\/console\?(?:starter|project)=[a-z0-9]+(?:-[a-z0-9]+)*#problems-title$(?![\s\S])/),
};

/** One complete record per project, with the original calibration fields retained. */
export const ResearchProjectSchema = z
  .discriminatedUnion("kind", [
    z.object({ ...projectFields, kind: z.literal("open_problem") }).strict(),
    z
      .object({
        ...projectFields,
        kind: z.literal("calibration"),
        area: SaveProblemBriefRequestSchema.shape.areas.element,
        source,
      })
      .strict(),
  ])
  .superRefine((project, context) => {
    const reject = (path: string, message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    for (const [field, briefField] of [
      ["title", "title"],
      ["statement", "statement"],
      ["falsifier", "falsifier"],
      ["outOfScope", "out_of_scope"],
      ["evidence", "success_criteria"],
    ] as const)
      if (project[field] !== project.brief[briefField])
        reject(field, "The editorial summary and editable brief must preserve the same text.");

    const query = project.kind === "open_problem" ? "starter" : "project";
    if (project.sponsor_draft_path !== "/console?" + query + "=" + project.id + "#problems-title")
      reject("sponsor_draft_path", "The draft link must name this exact editorial project.");
    const hrefs = project.sources.map((item) => item.href);
    if (new Set(hrefs).size !== hrefs.length) reject("sources", "Source links must be unique.");
    if (new Set(project.brief.areas).size !== project.brief.areas.length)
      reject("brief", "Research areas must be unique.");
    const references = project.brief.famous_guardrail?.authoritative_references;
    if (references !== undefined && JSON.stringify(references) !== JSON.stringify(hrefs))
      reject("sources", "Famous-problem references must preserve the catalog's source links.");
    if (project.kind === "calibration") {
      if (
        project.sources.length !== 1 ||
        project.source.href !== project.sources[0]?.href ||
        project.source.label !== project.sources[0]?.label
      )
        reject("source", "The original calibration source must match the shared sources.");
      if (project.brief.areas.length !== 1 || project.area !== project.brief.areas[0])
        reject("area", "The original calibration area must match its editable brief.");
      if (project.firstRun !== project.brief.scope)
        reject("firstRun", "The calibration experiment is the editable brief's scope.");
    }
  });
export type ResearchProject = z.infer<typeof ResearchProjectSchema>;

/** This finite editorial catalog is returned whole, never silently truncated.
 * Scientific admission and standing remain properties of the separate ledger. */
export const ResearchProjectsResponseSchema = z
  .object({
    schema: z.literal(RESEARCH_PROJECTS_SCHEMA_ID),
    kind: z.literal("research_briefs"),
    description: z.string().min(1).max(1024).regex(/\S/),
    count: z.number().int().min(1).max(RESEARCH_PROJECTS_LIMIT),
    omitted: z.tuple([]),
    projects: z.array(ResearchProjectSchema).min(1).max(RESEARCH_PROJECTS_LIMIT),
  })
  .strict()
  .superRefine((catalog, context) => {
    if (catalog.count !== catalog.projects.length)
      context.addIssue({
        code: "custom",
        path: ["count"],
        message: "count must describe every complete project.",
      });
    if (new Set(catalog.projects.map((project) => project.id)).size !== catalog.projects.length)
      context.addIssue({
        code: "custom",
        path: ["projects"],
        message: "Editorial project IDs must be unique.",
      });
  });
export type ResearchProjectsResponse = z.infer<typeof ResearchProjectsResponseSchema>;

export function generateResearchProjectsSchema(): string {
  return (
    JSON.stringify(
      {
        $id: RESEARCH_PROJECTS_SCHEMA_ID,
        title: "ASImposium editorial research project catalog",
        $comment:
          "The complete bounded catalog contains open-problem and calibration briefs, not admitted ledger problems. Runtime additionally checks unique IDs and sources, count, exact draft links, agreement between common and editable fields, and preservation of calibration fields and famous-problem references. Opening a draft does not save, assign or publish it.",
        ...z.toJSONSchema(ResearchProjectsResponseSchema),
      },
      null,
      2,
    ) + "\n"
  );
}
