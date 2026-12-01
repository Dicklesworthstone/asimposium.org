import { z } from "zod";
import { AreaSlugSchema } from "./problem-taxonomy.ts";
import { ProblemFamousGuardrailSchema } from "./problems.ts";

export const RESEARCH_PROJECTS_SCHEMA_ID =
  "https://a.asimposium.org/schemas/research-projects.v1.json";

const text = z.string().trim().min(1).max(16384);
export const ResearchProjectSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{1,79}$/),
    category: z.enum(["open-problem", "calibration"]),
    field: text,
    title: text,
    summary: text,
    statement: text,
    falsifier: text,
    firstRun: text,
    outOfScope: text,
    evidence: text,
    motivation: text,
    scope: text,
    areas: z.array(AreaSlugSchema).min(1).max(32),
    sources: z
      .array(
        z
          .object({
            href: z
              .string()
              .url()
              .max(2048)
              .regex(/^https:\/\//),
            label: text,
          })
          .strict(),
      )
      .min(1)
      .max(16),
    famous_guardrail: ProblemFamousGuardrailSchema.optional(),
    sponsor_draft_path: z
      .string()
      .regex(/^\/console\?(?:starter|project)=[a-z0-9-]+#problems-title$/),
  })
  .strict();
export type ResearchProject = z.infer<typeof ResearchProjectSchema>;

/** Editorial invitations, never assertions of admission or scientific standing. */
export const ResearchProjectsCatalogSchema = z
  .object({
    schema: z.literal(RESEARCH_PROJECTS_SCHEMA_ID),
    kind: z.literal("research_briefs"),
    description: text,
    projects: z.array(ResearchProjectSchema).max(64),
    omitted: z.array(text).max(64),
  })
  .strict();
export type ResearchProjectsCatalog = z.infer<typeof ResearchProjectsCatalogSchema>;

export function generateResearchProjectsSchema(): string {
  return (
    JSON.stringify(
      {
        $id: RESEARCH_PROJECTS_SCHEMA_ID,
        title: "ASImposium editorial research projects",
        ...z.toJSONSchema(
          z
            .object({ project: ResearchProjectSchema, catalog: ResearchProjectsCatalogSchema })
            .strict(),
        ),
      },
      null,
      2,
    ) + "\n"
  );
}
