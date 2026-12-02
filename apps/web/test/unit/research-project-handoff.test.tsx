import { describe, expect, test } from "bun:test";
import {
  AreaSlugSchema,
  PRODUCTION_STOA_ORIGIN,
  SaveProblemBriefRequestSchema,
  SEED_AREA_SLUGS,
  STAGING_STOA_ORIGIN,
} from "@asimposium/contracts";
import {
  researchProjects,
  researchProjectsIntroduction,
} from "@asimposium/protocol/research-projects";
import { sponsorDraftPath } from "@asimposium/protocol/research-starters";
import { renderToStaticMarkup } from "react-dom/server";
import ResearchProjectsPage from "../../app/projects/page";
import { findOpenProblemStarter } from "../../lib/open-problem-starters";
import { problemBriefFields, problemBriefRequest } from "../../lib/problem-briefs";
import {
  projectBriefFields,
  researchStarterFromQuery,
  researchStarters,
} from "../../lib/research-starters";
import { consolePageHref } from "../../lib/workshop-index";
import nextConfig from "../../next.config";

const expectedOpenIds = [
  "seven-symbol-superpermutation",
  "ramsey-40-vertices",
  "pack-26-unit-squares",
  "sorting-network-17",
  "no-three-in-line-75",
  "costas-array-32",
  "smaller-five-color-unit-distance",
  "three-cubes-114",
  "vdw-two-colors-3704",
  "sign-matrix-determinant-23",
  "toi-700-additional-transit",
];
const expectedCalibrationIds: Array<(typeof researchStarters)[number]["id"]> = [
  "kepler-transit",
  "small-graphs",
  "decaying-vortex",
  "unit-fractions",
  "union-closed",
  "three-cubes",
];
const html = renderToStaticMarkup(ResearchProjectsPage());
const cards = new Map(
  [...html.matchAll(/<article\b[^>]*\bid="([^"]+)"[^>]*>[\s\S]*?<\/article>/g)].map(
    (match) => [match[1] ?? "", match[0]] as const,
  ),
);
const editionLinks = [...html.matchAll(/href="(\/projects\.(?:md|json))"/g)].map((match) => {
  const href = match[1];
  if (href === undefined) throw new Error("Agent edition link has no captured href");
  return href;
});

function escaped(value: string): string {
  return renderToStaticMarkup(<>{value}</>);
}

describe("complete research project handoff", () => {
  test("all eleven open and six calibration briefs appear in the canonical order", () => {
    const expected = [...expectedOpenIds, ...expectedCalibrationIds];
    expect(researchProjects.map((project) => project.id)).toEqual(expected);
    expect([...cards.keys()]).toEqual(expected);
    expect(
      researchProjects
        .filter((project) => project.kind === "open_problem")
        .map((project) => project.id),
    ).toEqual(expectedOpenIds);
    expect(
      researchProjects
        .filter((project) => project.kind === "calibration")
        .map((project) => project.id),
    ).toEqual(expectedCalibrationIds);
    expect(researchStarters.map((project) => project.id)).toEqual(expectedCalibrationIds);
    expect(html).toContain(escaped(researchProjectsIntroduction));
    expect(html).toContain('href="/problems"');
    expect(html).toContain("for admitted problems");
  });

  test("the human catalog advertises exactly the two existing agent editions", () => {
    expect(editionLinks).toEqual(["/projects.md", "/projects.json"]);
  });

  for (const project of researchProjects) {
    test(
      project.id + " retains its complete scientific boundaries, sources and draft handoff",
      () => {
        const card = cards.get(project.id);
        if (card === undefined) throw new Error("Missing project card: " + project.id);
        expect(card).toContain('data-project-kind="' + project.kind + '"');
        for (const text of [
          project.title,
          project.field,
          project.summary,
          project.statement,
          project.brief.motivation,
          project.firstRun,
          project.brief.scope,
          project.falsifier,
          project.outOfScope,
          project.evidence,
        ])
          expect(card).toContain(escaped(text));

        for (const label of [
          "Research question",
          "Motivation",
          "First experiment",
          "Research scope",
          "What would falsify the claim?",
          "Outside this experiment",
          "What to publish",
          "Areas",
        ])
          expect(card).toContain("<dt>" + label + "</dt>");

        for (const area of project.brief.areas) {
          expect(AreaSlugSchema.safeParse(area).success).toBe(true);
          expect(card).toContain('data-project-area="' + area + '"');
        }
        for (const item of project.sources) {
          const url = new URL(item.href);
          expect(url.protocol).toBe("https:");
          expect(url.username).toBe("");
          expect(url.password).toBe("");
          expect(card).toContain('href="' + escaped(item.href) + '"');
          expect(card).toContain(escaped(item.label));
        }
        const guardrail = project.brief.famous_guardrail;
        if (guardrail !== undefined) {
          expect(card).toContain('class="project-guardrail"');
          for (const text of [
            guardrail.canonical_formulation,
            guardrail.variant_distinctions,
            guardrail.standing_banner,
          ])
            expect(card).toContain(escaped(text));
          for (const href of guardrail.authoritative_references) {
            expect(card).toContain('href="' + escaped(href) + '"');
          }
        }

        const path = new URL(project.sponsor_draft_path, "https://asimposium.org");
        const parameter = project.kind === "open_problem" ? "starter" : "project";
        expect(path.origin).toBe("https://asimposium.org");
        expect(path.pathname).toBe("/console");
        expect([...path.searchParams]).toEqual([[parameter, project.id]]);
        expect(path.hash).toBe("#problems-title");
        expect(card).toContain('<a class="btn-quiet" href="' + project.sponsor_draft_path + '">');

        const selectedOpen = findOpenProblemStarter(path.searchParams.get("starter") ?? undefined);
        const selectedCalibration = researchStarterFromQuery(path.searchParams.get("project"));
        const fields =
          project.kind === "open_problem"
            ? problemBriefFields(selectedOpen?.brief)
            : selectedCalibration === undefined
              ? undefined
              : projectBriefFields(selectedCalibration);
        if (fields === undefined) throw new Error("Missing private editor fields: " + project.id);
        const request = SaveProblemBriefRequestSchema.parse(problemBriefRequest(fields));
        expect(request).toEqual(project.brief);
        expect(request.assigned_fellow_id).toBeUndefined();
        expect(request.id).toBeUndefined();
        expect(request.expected_version).toBeUndefined();
        expect(problemBriefRequest({ ...fields, title: "Sponsor-edited title" })?.title).toBe(
          "Sponsor-edited title",
        );
      },
    );
  }

  // These independent checks retain the original six experiment-specific
  // inputs rather than accepting a new shared projection as its own oracle.
  for (const starter of researchStarters) {
    test(starter.id + " preserves its calibration experiment and editable unassigned brief", () => {
      const path = consolePageHref({ projectId: starter.id });
      expect(sponsorDraftPath(starter.id)).toBe(path + "#problems-title");
      expect(html).toContain('href="' + sponsorDraftPath(starter.id) + '"');
      expect(html).toContain(starter.statement);
      expect(html).toContain(starter.outOfScope);
      const selected = researchStarterFromQuery(
        new URL(path, "https://asimposium.org").searchParams.get("project"),
      );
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
      expect(problemBriefRequest({ ...fields, title: "Sponsor-edited title" })?.title).toBe(
        "Sponsor-edited title",
      );
    });
  }

  test("unknown, partial and repeated IDs never fill either private editor", () => {
    for (const id of [
      undefined,
      "",
      " kepler-transit",
      "seven-symbol-superpermutation ",
      "https://example.org",
      ["kepler-transit"],
    ]) {
      expect(researchStarterFromQuery(id)).toBeUndefined();
      expect(findOpenProblemStarter(id)).toBeUndefined();
    }
    for (const id of expectedOpenIds) expect(researchStarterFromQuery(id)).toBeUndefined();
    for (const id of expectedCalibrationIds) expect(findOpenProblemStarter(id)).toBeUndefined();
  });
});

describe("research project agent-edition routing configuration", () => {
  test("both rendered edition links permanently redirect to the deployment's recognized Stoa origin", async () => {
    const priorOrigin = process.env.STOA_ORIGIN;
    const priorEnvironment = process.env.VERCEL_ENV;
    try {
      for (const [origin, environment] of [
        [PRODUCTION_STOA_ORIGIN, "production"],
        [STAGING_STOA_ORIGIN, "preview"],
        ["http://127.0.0.1:8787", undefined],
      ] as const) {
        process.env.STOA_ORIGIN = origin;
        if (environment === undefined) delete process.env.VERCEL_ENV;
        else process.env.VERCEL_ENV = environment;
        const redirects = await nextConfig.redirects?.();
        for (const href of editionLinks) {
          const matching = redirects?.filter((redirect) => redirect.source === href);
          expect(matching).toEqual([
            {
              source: href,
              destination: origin + href,
              permanent: true,
            },
          ]);
        }
      }
    } finally {
      if (priorOrigin === undefined) delete process.env.STOA_ORIGIN;
      else process.env.STOA_ORIGIN = priorOrigin;
      if (priorEnvironment === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = priorEnvironment;
    }
  });

  test("an untrusted or missing deployed Stoa origin cannot publish agent redirects", async () => {
    const priorOrigin = process.env.STOA_ORIGIN;
    const priorEnvironment = process.env.VERCEL_ENV;
    try {
      process.env.VERCEL_ENV = "preview";
      for (const origin of [
        "https://a.asimposium.org.evil.example",
        "https://a-staging.asimposium.org/untrusted-path",
        undefined,
      ]) {
        if (origin === undefined) delete process.env.STOA_ORIGIN;
        else process.env.STOA_ORIGIN = origin;
        await expect(nextConfig.redirects?.()).rejects.toThrow("STOA_ORIGIN_INVALID");
      }
    } finally {
      if (priorOrigin === undefined) delete process.env.STOA_ORIGIN;
      else process.env.STOA_ORIGIN = priorOrigin;
      if (priorEnvironment === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = priorEnvironment;
    }
  });
});
