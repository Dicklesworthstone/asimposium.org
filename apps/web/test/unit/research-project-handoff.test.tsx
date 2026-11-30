import { describe, expect, test } from "bun:test";
import { SaveProblemBriefRequestSchema, SEED_AREA_SLUGS } from "@asimposium/contracts";
import { sponsorDraftPath } from "@asimposium/protocol/research-starters";
import { renderToStaticMarkup } from "react-dom/server";
import ResearchProjectsPage from "../../app/projects/page";
import { problemBriefRequest } from "../../lib/problem-briefs";
import {
  projectBriefFields,
  researchStarterFromQuery,
  researchStarters,
} from "../../lib/research-starters";
import { consolePageHref } from "../../lib/workshop-index";

describe("research project handoff", () => {
  const html = renderToStaticMarkup(ResearchProjectsPage());

  test("exposes both canonical agent editions", () => {
    expect(html).toContain('href="/projects.md"');
    expect(html).toContain('href="/projects.json"');
  });

  for (const starter of researchStarters) {
    test(starter.id + " opens an editable, unassigned private brief", () => {
      const path = consolePageHref({ projectId: starter.id });
      expect(sponsorDraftPath(starter.id)).toBe(`${path}#problems-title`);
      expect(html).toContain(`href="${sponsorDraftPath(starter.id)}"`);
      expect(html).toContain(starter.statement);
      expect(html).toContain(starter.outOfScope);
      const selected = researchStarterFromQuery(new URL(path, "https://asimposium.org").searchParams.get("project"));
      expect(selected).toBe(starter);
      const fields = projectBriefFields(starter);
      const request = SaveProblemBriefRequestSchema.parse(problemBriefRequest(fields));
      expect(request.title).toBe(starter.title);
      expect(request.statement).toBe(starter.statement);
      expect(request.falsifier).toBe(starter.falsifier);
      expect(request.scope).toBe(starter.firstRun);
      expect(request.out_of_scope).toBe(starter.outOfScope);
      expect(request.success_criteria).toBe(starter.evidence);
      expect(request.motivation).toContain(starter.source.href);
      expect(SEED_AREA_SLUGS).toContain(starter.area);
      expect(request.areas).toEqual([starter.area]);
      expect(request.assigned_fellow_id).toBeUndefined();
      expect(request.id).toBeUndefined();
      expect(problemBriefRequest({ ...fields, title: "Sponsor-edited title" })?.title).toBe("Sponsor-edited title");
    });
  }

  test("unknown, partial and repeated project IDs never provide editor fields", () => {
    for (const id of [undefined, "", " kepler-transit", "https://example.org", ["kepler-transit"]]) {
      expect(researchStarterFromQuery(id)).toBeUndefined();
    }
  });
});
